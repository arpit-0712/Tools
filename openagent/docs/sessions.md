# Sessions and compaction

Sessions make long-running work resumable. openagent stores them as append-only JSONL files, one
record per line, under `~/.openagent/sessions` by default.

## Storage

```yaml
sessions:
  enabled: true
  directory: ~/.openagent/sessions
  autoSave: true
```

- `enabled: false` disables the store. `--session` and `--continue` are rejected.
- `directory` supports `~` and environment variables and is created with mode `0700`.
- Files are written with mode `0600`.
- `autoSave: false` means new runs are not persisted. Explicit resume still works.
- `--no-save` disables persistence for one run.

Session ids look like:

```text
20260101-120000-ab12cd
```

They are a UTC timestamp plus six random hex characters. Ids contain only letters, digits, `-`, and
`_`.

## CLI commands

```bash
openagent sessions list
openagent sessions list --json
openagent sessions show <id>
openagent sessions show <id> --messages
openagent sessions show <id> --json
openagent sessions delete <id> --force
```

Resume:

```bash
openagent --session 20260101-120000-ab12cd
openagent --continue
```

- `--continue` picks the most recently updated session whose recorded `cwd` matches the current
  workspace.
- If no session matches, a warning is printed and a new session starts.
- If a resumed session was created in a different workspace, openagent warns but still resumes.
- Resuming restores messages and token usage, then starts the agent with the current tools and
  config. Tool calls from the old session are displayed as historical entries.

## File format

Each line is a standalone JSON object. A crash can lose the final record but not corrupt earlier
ones.

```jsonl
{"type":"meta","version":1,"id":"20260101-120000-ab12cd","createdAt":"2026-01-01T12:00:00.000Z","cwd":"/work/project","profile":"default","provider":"anthropic","model":"claude-sonnet-4-5","title":"New session"}
{"type":"title","ts":1767268800000,"title":"Fix the parser"}
{"type":"message","ts":1767268800100,"message":{"role":"user","content":"Fix the parser"}}
{"type":"message","ts":1767268801200,"message":{"role":"assistant","content":[...]}}
{"type":"message","ts":1767268801500,"message":{"role":"tool","content":[...]}}
{"type":"usage","ts":1767268801600,"usage":{"promptTokens":1200,"completionTokens":340,"totalTokens":1540}}
{"type":"compact","ts":1767268900000,"messages":[...]}
```

Record types:

| Type | Purpose |
| --- | --- |
| `meta` | Required once at the top: id, workspace, profile, provider, model. |
| `message` | One AI SDK `ModelMessage` (user, assistant, tool, or system). |
| `usage` | Incremental token usage; multiple records are summed on load. |
| `title` | Latest human-readable title. |
| `compact` | A full replacement message list produced by compaction. |

Loading rules:

- Malformed lines are skipped with a warning, except a truncated final line which is ignored
  silently.
- Invalid records are skipped.
- A file without a `meta` record fails to load.
- Files over 100 MB are refused.

Compaction and `/clear` rewrite the file atomically: write a temporary file, then rename over the
original. This keeps resume deterministic instead of relying on append-only tombstones.

## Titles

The first user message becomes the session title (first 70 characters, one line). `/clear` resets the
title to `New session`, so the next message sets a new one. `sessions list` shows the latest title.

## Compaction

Long conversations eventually exceed the model's context window. Compaction summarizes older turns
and replaces them, keeping recent turns verbatim.

```yaml
agent:
  contextWindow: 128000
  compaction:
    enabled: true
    threshold: 0.8
    keepRecentMessages: 8
    provider: anthropic
    model: claude-haiku-4-5
    maxSummaryTokens: 1500
```

Behavior:

- Triggered before a request when estimated tokens reach `contextWindow × threshold`.
- Also available as `/compact` and via `agent.compactNow()`.
- The cut point is always a **user-message boundary**, so assistant tool calls stay with their tool
  results.
- Earlier messages are summarized by the compaction model (or the active model).
- The summary preserves goals, constraints, decisions, files and symbols touched, commands and
  results, failures, open questions, and the next step.
- If summarization fails or is aborted, a deterministic fallback summary is used rather than losing
  the session.
- If the context is still near the limit after compaction, a warning is emitted.
- The compacted history is written as a `compact` record, replacing earlier messages on resume.

Token estimates are approximate. They are intentionally conservative and do not require a
tokenizer.

## Manual context control

| Action | Effect |
| --- | --- |
| `/compact` | Summarize older turns now. |
| `/clear` | Drop the conversation but keep the process, tools, and session id. |
| `--no-save` | Do not persist anything for this run. |
| New session | Start with no history. |

`/clear` rewrites the JSONL file to contain only metadata, usage reset, and the title
`New session`. It does not delete the file.

## Headless sessions

Headless runs create sessions too, unless `--no-save` is passed or persistence is disabled.

```bash
openagent -p "first step" --json          # result includes sessionId
openagent --session <id> -p "second step"
```

The `--json` result and the `stream-json` `start`/`result` records include the session id, so CI can
resume deterministically.

## Privacy

Sessions contain prompts, file contents, tool output, and diffs. Treat the sessions directory like
shell history. To avoid writing them at all:

```bash
openagent --no-save
```

Or disable persistence:

```yaml
sessions:
  enabled: false
```

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `Session not found` | Run `openagent sessions list`; the id must match exactly. |
| Resume says the workspace differs | The session was created elsewhere; it still loads. |
| `--continue` starts a new session | No saved session matches the current `cwd`. |
| Session file too large | Start a new session; files over 100 MB are refused. |
| Missing messages after a crash | The final partial line is ignored by design. |
