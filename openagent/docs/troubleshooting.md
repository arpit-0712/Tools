# Troubleshooting

Start with diagnostics:

```bash
node --version
openagent config path
openagent config validate
openagent models
openagent --debug -p "say hello"
```

Interactive logs go to `~/.openagent/logs/openagent.log` by default. Headless logs go to stderr.

---

## Installation and runtime

### `SyntaxError: Invalid or unexpected token` with `#!`

The published bundle must start with exactly one shebang. This repository's `tsup.config.ts` lets
esbuild emit it; do not add a second `banner`. Rebuild:

```bash
npm run build
head -1 dist/cli.js
```

### `ERR_UNSUPPORTED_DIR_IMPORT` or ESM errors

openagent is ESM-only. Use Node 20 or newer and run the built file with `node dist/cli.js`, not by
importing source files with plain Node. For source runs use `npm run dev --`.

### `esbuild` install scripts were not approved

npm may warn that `esbuild`'s install script was blocked. `tsx`, `tsc`, and the build still work in
most environments. If the build fails with a missing binary, approve the script:

```bash
npm rebuild esbuild
```

### Command not found after `npm link`

Check that the npm global bin directory is on `PATH`:

```bash
npm bin -g        # older npm
npm prefix -g
```

You can always run `node dist/cli.js`.

---

## Configuration

### `ConfigError: Invalid configuration`

The message lists each field and reason. Common causes:

- Unknown key (typos are rejected).
- `defaultProfile` names a profile that does not exist.
- A profile references a provider that does not exist.
- A regex in `blockedBashPatterns` or `autoApproveBashPatterns` is invalid.
- `openai-compatible` provider has no `baseURL`.
- `apiKey` and `apiKeyEnv` are both set.

Run:

```bash
openagent config validate
openagent config init --force
```

### `Missing environment variable "X" referenced in ...`

A `${VAR}` placeholder has no value. Export it, use `${VAR:-fallback}`, or escape the literal with
`$${VAR}`.

### Config file is ignored

Check the merge order:

```bash
openagent config path
openagent config show
```

An explicit `--config` replaces the project layers. `OPENAGENT_CONFIG` behaves the same way. If both
project files exist, `.openagent.yaml` wins over `.openagent/config.yaml`.

### Arrays behave differently than expected

Objects merge; arrays replace. Setting:

```yaml
permissions:
  autoApprove: [read_file]
```

replaces the default list. Include every entry you want.

### `config show` omits a secret

That is intentional. `config show` redacts keys. `config validate` reports the resolved profile but
not secret values.

---

## Providers

### `MISSING_API_KEY`

- Export the variable named by `apiKeyEnv`.
- If `apiKeyEnv` is set, it must exist, even with `requiresApiKey: false`.
- Local providers can omit `apiKeyEnv` and set `requiresApiKey: false`.

```bash
export ANTHROPIC_API_KEY=...
openagent --profile default
```

### `ProviderError` with HTTP status

| Status | Meaning |
| --- | --- |
| 401 | Bad or missing credentials. |
| 403 | Key lacks scope or model access. |
| 404 | Model id is wrong or unavailable. |
| 429 | Rate limited; retry, switch profile, or lower `maxSteps`. |
| 5xx | Provider outage; retry later. |

Run `openagent models` and compare the model id exactly.

### `Failed to initialize provider`

Usually an invalid `baseURL`, unsupported header, or a missing SDK dependency. Check the provider
block and try the built-in defaults.

### Local model server connection refused

- Ollama: `ollama serve`, base URL `http://localhost:11434/v1`.
- vLLM: base URL `http://localhost:8000/v1`.
- LM Studio: start the local server, base URL `http://localhost:1234/v1`.
- OpenCode: start the service, then use the URL from `opencode service status` (for example
  `http://127.0.0.1:49374`). Set `OPENCODE_BASE_URL` to that URL and `OPENCODE_PASSWORD` if needed.

Confirm with:

```bash
curl http://localhost:11434/api/tags
curl http://localhost:8000/v1/models
opencode api get /api/info
```

### Model responds but never calls tools

Some local models do not support tool calling reliably. Try a larger coding model, reduce the
prompt size, or increase `contextWindow`. Also check `openagent models` and the model's capabilities.

### Context-length errors

- Enable compaction (`agent.compaction.enabled: true`).
- Lower `contextWindow` to the model's actual limit.
- Run `/compact` or start a new session.
- Reduce tool output with `permissions.maxToolOutputBytes`.

---

## Permissions

### "Approval required, but no interactive approver is available"

You are in headless mode without an explicit opt-in. Use:

```bash
--permission-mode acceptEdits
--auto-approve <tool>
--permission-mode bypass
```

### A command is blocked in every mode

It matched `permissions.blockedBashPatterns`. The error includes the matching regex. Run a narrower
command or deliberately change the config.

### A tool still prompts after adding it to `autoApprove`

`permissions.requireApproval` is checked before `autoApprove` and forces a prompt. Remove the tool
from `requireApproval`, approve it with `[a]`, or pass `--auto-approve <tool>`.

### Plan mode denies everything

Plan mode is read-only by design. Non-read tools are denied before any prompt. Switch mode:

```bash
openagent --permission-mode default
```

### Writes fail outside the workspace

Set `permissions.allowOutsideWorkspace: true` if that is intentional. Otherwise run with `--cwd` set
to the correct workspace.

### Protected path error

`.git/**` and `.openagent/**` cannot be written by default. Change `permissions.protectedPaths` only
if you understand the risk.

---

## Tools

### `edit_file` says the string was not found

Matching is exact, including whitespace, indentation, and line endings. Re-read the file and copy
the text precisely. On Windows-created files, line endings may be `\r\n`.

### `edit_file` says the string matched multiple times

Add surrounding context or set `replace_all: true`. The error lists the matching line numbers.

### `edit_file` refuses a large file

Raise `permissions.maxFileSizeBytes` or use `write_file` intentionally for a full rewrite.

### `bash` times out

Raise `permissions.maxBashTimeoutMs` (max 1 hour) or pass a larger `timeout_ms` up to that cap. Check
for a command waiting on stdin; there is no TTY.

### `bash` output is truncated

Output is capped at `permissions.maxToolOutputBytes`. Increase it or redirect to a file and read the
relevant part.

### Binary file errors

File tools are for UTF-8 text. Use external tools for images, archives, and compiled artifacts.

---

## MCP

### Server failed to connect

- Verify the command and args exist.
- Check `cwd`.
- Check required env variables. MCP stdio servers only receive `permissions.envAllowlist`,
  `permissions.env`, and the server's `env`.
- Raise `timeoutMs`.

### Connected but no tools

The server returned an empty tool list. Check its logs. openagent logs stderr at debug level.

### MCP tool permission denied

- Set `autoApprove: true` for a trusted server.
- Use `--auto-approve mcp__server__tool`.
- Check plan mode and `tools.deny`.

### SSE 401/403

Check the `headers` block and environment interpolation. `${MCP_TOKEN}` fails at load time if unset;
use `${MCP_TOKEN:-fallback}` only for non-secret defaults.

### TUI looks corrupted after adding MCP

MCP stderr is captured, but a server writing directly to the terminal can still interfere. Run with
`--debug`, inspect the log file, and prefer stdio servers with `stderr: 'pipe'` behavior.

---

## Plugins

### Plugin not loaded

- The path resolves against the workspace, not the config file.
- Bare package names resolve from the workspace's `node_modules`.
- Built CLI imports JavaScript, not TypeScript. Compile `.ts` plugins or use `.mjs`.
- An invalid tool skips the whole plugin with a warning.
- Duplicate tool names keep the first definition.

### Plugin tool times out

Raise `tools.pluginTimeoutMs` or make the tool faster. Honor `context.signal` so aborts stop work.

### Plugin tool never appears

Check `tools.deny`, profile `tools.allow`, `--disable-tool`, and plan mode. Run `/tools` in the TUI
or `openagent --debug` and look for load warnings.

---

## Sessions

### `Session not found`

```bash
openagent sessions list
openagent sessions show <id>
```

Ids are case-sensitive and contain only letters, digits, `-`, and `_`.

### `--continue` starts a new session

There is no saved session whose recorded `cwd` matches the current workspace. Use `--session <id>`
instead.

### Session resume is rejected

`--session`/`--continue` require persistence. Remove `--no-save`, set `sessions.enabled: true`, and
avoid `sessions.autoSave: false` for new sessions (explicit resume still works with autoSave off).

### Session file grows forever

Compaction rewrites the file, but frequent sessions and large tool outputs still add up. Delete old
sessions:

```bash
openagent sessions delete <id> --force
```

### Missing last message after a crash

The final partial JSONL line is ignored by design. Earlier records remain valid.

---

## TUI

### Layout is broken or duplicated

- Ink requires a TTY. Headless mode is used automatically when stdin is not a TTY.
- Do not write to stdout from plugins or MCP servers.
- Reduce `ui.maxVisibleMessages` if the terminal is slow.

### Approval prompt does not respond

The prompt accepts `y`, `n`, `a`, arrow keys, `Tab`, `Enter`, and `Esc`. If the terminal is not
focused or a spinner is blocking input, press `Esc` and retry.

### `Ctrl+C` does not exit

`Ctrl+C` interrupts a running request first. Press it again while idle to exit. `/exit` always quits.

### Colors are unreadable

Set `ui.theme: light` or `dark` explicitly. `auto` follows terminal capabilities.

---

## Headless

### `--json` prints an error object

Inspect `error.code` and `error.hint`. Config and usage errors use exit code 2; provider failures use
1; aborts use 130.

### `--json` and `--stream-json` together

They are mutually exclusive. Pick one.

### Piped stdin is ignored

It is only read when stdin is not a TTY. If you run inside a tool that allocates a pseudo-TTY, pass
the content with `-p` or as a positional prompt.

### Piping to `head` stops output early

Piping a long command such as `openagent models --remote` into `head` closes stdout early. openagent
exits quietly on `EPIPE`; redirect to a file if you need the full output.

### No output

- `--quiet` silences logs but not the answer.
- Check the exit code.
- Run without `--json` to see streamed text.
- Use `--debug` for diagnostics.

### CI job hangs

A command may be waiting for input. The `bash` tool has no TTY, but an MCP or plugin tool might
block. Set timeouts and avoid interactive tools.

---

## Debugging checklist

```bash
node --version
openagent --version
openagent config path
openagent config validate
openagent config show
openagent models
openagent --debug -p "say hello"
openagent sessions list
```

If a provider call fails, include the provider type, model id, HTTP status, and the redacted error in
any bug report. Never include API keys or full session files.
