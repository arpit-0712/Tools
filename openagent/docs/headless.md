# Headless and CI usage

openagent can run one prompt and exit. This is the mode to use from scripts, cron jobs, editors, and
CI pipelines.

## Invocation

```bash
openagent "summarize this repository"
openagent -p "summarize this repository"
```

Both forms are equivalent. Do not pass both. Piped stdin becomes the prompt when none is given, and
is appended to the prompt when both are present:

```bash
git diff | openagent "review this change"
cat error.log | openagent "find the root cause"
openagent -p "summarize this" < README.md
```

Appended input is wrapped in `<stdin>…</stdin>` so the model can distinguish instructions from data.
Input is capped at 10 MB. Interactive mode is used only when no prompt is provided and stdin is a
TTY.

## Output formats

### Text (default)

The answer streams to stdout. Logs go to stderr.

```bash
openagent -p "explain src/agent/loop.ts"
```

### JSON

One object, printed after the run completes.

```bash
openagent -p "list risks" --json
```

```json
{
  "text": "…",
  "finishReason": "stop",
  "steps": 3,
  "usage": {
    "promptTokens": 1200,
    "completionTokens": 340,
    "totalTokens": 1540
  },
  "sessionId": "20260101-120000-ab12cd",
  "aborted": false,
  "durationMs": 8421,
  "toolEvents": []
}
```

`finishReason` is the AI SDK reason for a completed run (`stop`, `tool-calls`, `length`, etc.) or
`aborted` when interrupted. Aborted results carry partial `text`, zero `usage`, `steps: 0`, and
`aborted: true`; the process exits with code 130.

`toolEvents` contains `tool-start`, `tool-approval`, `tool-approved`, `tool-denied`, and
`tool-result` records. Tool result content is truncated to 20,000 bytes in the event stream.

Errors in JSON mode:

```json
{
  "error": {
    "name": "MissingApiKeyError",
    "code": "MISSING_API_KEY",
    "message": "…",
    "hint": "…"
  }
}
```

### Stream JSON

Newline-delimited JSON, emitted as the run progresses.

```bash
openagent -p "refactor the parser" --stream-json
```

| Record | Fields |
| --- | --- |
| `start` | `sessionId`, `workspace`, `profile`, `provider`, `model`, `tools` |
| `reasoning` | `delta` (streamed reasoning/thinking text, when the provider emits it) |
| `tool-start` | `id`, `name`, `category`, `summary` |
| `tool-approval` | `id`, `tool`, `risk`, `summary` |
| `tool-approved` | `id`, `name`, `reason` |
| `tool-denied` | `id`, `name`, `reason` |
| `tool-result` | `id`, `name`, `isError`, `durationMs`, `content`, optional `diff` |
| `usage` | `usage` |
| `compaction` | `summarizedMessages`, `tokensBefore`, `tokensAfter`, `usedFallback` |
| `warning` | `message` |
| `result` | `text`, `finishReason`, `steps`, `usage`, `sessionId`, `aborted`, `durationMs` |
| `error` | `name`, `code`, `message`, optional `hint` |

Example:

```jsonl
{"type":"start","sessionId":"20260101-120000-ab12cd","workspace":"/work/project","profile":"default","provider":"anthropic","model":"claude-sonnet-4-5","tools":["read_file","edit_file","bash"]}
{"type":"tool-start","id":"call_1","name":"read_file","category":"read","summary":"src/cli.tsx"}
{"type":"tool-result","id":"call_1","name":"read_file","isError":false,"durationMs":12,"content":"src/cli.tsx (lines 1-..."}
{"type":"result","text":"…","finishReason":"stop","steps":2,"usage":{...},"sessionId":"20260101-120000-ab12cd","aborted":false,"durationMs":5210}
```

Unknown future record types should be ignored by consumers.

## Approvals in headless mode

There is no approval UI. Any tool that would prompt is **denied**. Enable behavior explicitly:

```bash
# File edits only
openagent -p "apply the migration" --permission-mode acceptEdits

# Trust one tool
openagent -p "run the tests" --auto-approve bash

# Trust several tools
openagent -p "format and test" --auto-approve bash,write_file

# Full autonomy (blocklist still applies)
openagent -p "do the task" --permission-mode bypass
```

`--auto-approve` overrides `permissions.requireApproval`; it is an explicit per-run opt-in. Plan
mode and the hard blocklist still win.

A denied tool is returned to the model as a failed tool result. The run is not aborted automatically;
the model may choose a different approach. `/dev/stdin`-driven tools that require a TTY fail
immediately rather than hanging.

## Sessions and resumes

Headless runs create sessions unless `--no-save` is passed.

```bash
result=$(openagent -p "first step" --json)
session=$(node -e 'const r=JSON.parse(process.argv[1]); console.log(r.sessionId)' "$result")
openagent --session "$session" -p "second step" --json
```

Use `--no-save` for throwaway requests:

```bash
openagent -p "explain this error" --no-save
```

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success. |
| `1` | Runtime failure (provider, tool, internal). |
| `2` | Usage or configuration error. |
| `130` | Interrupted (SIGINT/SIGTERM or aborted run). |

Tool-level permission denials appear in the result rather than terminating the process: the model
receives a failed tool result and may try another approach. Check `text`, `finishReason`, and
`toolEvents` if you need stricter CI semantics.

Signals:

- First `SIGINT`/`SIGTERM` aborts the run and produces a partial result.
- A second `SIGINT` exits immediately with 130.

## Logging

- Headless logs go to stderr.
- `--quiet` silences logs; stdout still carries the answer.
- `--debug` enables debug logs and stack traces in fatal error output.
- Interactive logs go to a file (`~/.openagent/logs/openagent.log` by default).

## CI patterns

### GitHub Actions

```yaml
name: openagent-review
on: pull_request

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20

      - run: npm ci
      - run: npm run build

      - name: Review the diff
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        run: |
          git diff origin/${{ github.base_ref }}...HEAD > /tmp/change.diff
          node dist/cli.js -p "Review this diff for correctness and security issues" \
            --json --no-save < /tmp/change.diff > /tmp/review.json
          node -e "const r=require('/tmp/review.json'); console.log(r.text)"
```

### Apply and verify

```bash
openagent -p "fix the failing tests and run them" \
  --permission-mode acceptEdits \
  --auto-approve bash \
  --json
```

### Read-only audit

```bash
openagent -p "audit this repository for secrets and unsafe defaults" \
  --permission-mode plan \
  --json
```

### Pipe to another tool

```bash
openagent -p "summarize the API surface" --stream-json \
  | jq -r 'select(.type == "result") | .text'
```

## Environment

Headless mode honors the same config and environment overrides:

```bash
OPENAGENT_PROFILE=local OPENAGENT_PERMISSION_MODE=plan \
  openagent -p "explain this code" --json
```

Use `--cwd` to target another workspace:

```bash
openagent --cwd /work/project -p "run the tests" --auto-approve bash
```

## Security checklist for CI

- Prefer `plan` or `acceptEdits` over `bypass`.
- Pass only the keys the job needs.
- Use `--no-save` unless you need resumability; session files contain source and tool output.
- Do not print `--json` results containing secrets into public logs.
- Pin the openagent version and review plugin/MCP configuration before enabling it in CI.
- Run untrusted repositories in a container with a read-only mount and no host credentials.
