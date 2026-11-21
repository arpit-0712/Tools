# openagent

**A model-agnostic agentic coding CLI for the terminal.**

openagent gives you a Claude Code–style coding agent that can run on Anthropic, OpenAI, Gemini,
OpenRouter, Ollama, vLLM, LM Studio, OpenCode, or any OpenAI-compatible endpoint. It ships with an
Ink/React TUI, a headless mode for scripts and CI, granular approval prompts, persistent sessions,
context compaction, MCP servers, and a plugin API.

```bash
openagent "fix the failing tests"
```

- **Bring your own model.** One CLI for hosted APIs and local inference.
- **Safe by default.** Read tools run freely; writes and shell commands ask first.
- **Headless when you need it.** Text, JSON, or newline-delimited JSON output.
- **Built for long sessions.** Append-only JSONL history plus automatic context compaction.
- **Extensible.** MCP servers (stdio, SSE, and streamable HTTP) and local plugin modules.
- **No hidden magic.** Fully typed TypeScript, explicit configuration, readable logs.

---

## Requirements

- Node.js **20 or newer**
- An API key for a hosted provider, or a running local model server

## Install

From this repository:

```bash
npm install
npm run build
npm link          # optional: installs the `openagent` command globally
```

Then run:

```bash
openagent --help
```

Or run without linking:

```bash
node dist/cli.js --help
npm run dev -- --help     # run the TypeScript sources with tsx
```

## Quick start

1. Export a provider key:

   ```bash
   export ANTHROPIC_API_KEY=sk-ant-...
   ```

2. Create a project config:

   ```bash
   cd /path/to/your/project
   openagent config init
   openagent config validate
   ```

3. Start the interactive UI:

   ```bash
   openagent
   ```

4. Or run one prompt headlessly:

   ```bash
   openagent -p "summarize the architecture of this repository"
   openagent -p "fix the failing tests" --permission-mode acceptEdits
   ```

## Providers

Built-in providers and their default models:

| Provider | `type` | Environment variable | Default model |
| --- | --- | --- | --- |
| Anthropic | `anthropic` | `ANTHROPIC_API_KEY` | `claude-sonnet-4-5` |
| OpenAI | `openai` | `OPENAI_API_KEY` | `gpt-5` |
| Google Gemini | `google` | `GOOGLE_GENERATIVE_AI_API_KEY` | `gemini-2.5-pro` |
| OpenRouter | `openrouter` | `OPENROUTER_API_KEY` | `anthropic/claude-sonnet-4.5` |
| Ollama | `ollama` | none | `qwen2.5-coder:7b` |
| vLLM | `vllm` | none (optional) | `Qwen/Qwen2.5-Coder-32B-Instruct` |
| LM Studio | `lmstudio` | none (optional) | `qwen2.5-coder-7b-instruct` |
| OpenCode | `opencode` | `OPENCODE_PASSWORD` (optional) | `default` |
| Custom | `openai-compatible` | configurable | configurable |

Switch profiles without editing anything:

```bash
openagent --profile local          # Ollama, no network egress
openagent --profile openai
openagent --provider google --model gemini-2.5-flash
openagent --profile opencode       # OpenCode server, no direct provider API key needed
```

For OpenCode V2, run `opencode service status` to see its URL. Set `OPENCODE_BASE_URL` to that URL
and `OPENCODE_PASSWORD` if the server requires a password. OpenCode generation through openagent is
text-only; openagent's built-in tools are not forwarded to the OpenCode server.

A custom OpenAI-compatible endpoint:

```yaml
providers:
  my-gateway:
    type: openai-compatible
    baseURL: https://gateway.example.com/v1
    apiKeyEnv: MY_GATEWAY_API_KEY
    headers:
      X-Team: platform
    models: [my-coder-large]
    defaultModel: my-coder-large

profiles:
  gateway:
    provider: my-gateway
    model: my-coder-large
    maxSteps: 25
```

```bash
openagent --profile gateway
```

See [docs/providers.md](docs/providers.md) for per-provider setup, local servers, and model listing.

## Interactive mode

Run `openagent` with no prompt to open the TUI.

| Key | Action |
| --- | --- |
| `Enter` | Send the prompt |
| `Esc` | Interrupt the active request |
| `Ctrl+C` | Abort the request, or exit when idle |
| `Ctrl+O` | Expand/collapse tool output |
| `Ctrl+L` | Clear the visible transcript |

Slash commands:

| Command | Action |
| --- | --- |
| `/help` | Show commands and keybindings |
| `/compact` | Summarize older turns to reclaim context |
| `/clear` | Start a fresh conversation in the same process |
| `/tools` | List enabled tools |
| `/session` | Show the session id and persistence status |
| `/exit` | Quit |

Tool approvals show a diff or command preview and accept:

```text
[y] Approve   [n] Deny   [a] Always allow this tool in this session
```

Arrow keys or `Tab` move the selection; `Enter` confirms; `Esc` denies.

## Headless mode

A positional prompt or `--print` runs one prompt and exits.

```bash
openagent "explain src/agent/loop.ts"
openagent -p "add a test for the config loader"
git diff | openagent "review this change"
```

Output formats:

```bash
openagent -p "list the riskiest files" --json
openagent -p "refactor the parser" --stream-json
```

`--json` prints one object:

```json
{
  "text": "…",
  "finishReason": "stop",
  "steps": 3,
  "usage": { "promptTokens": 1200, "completionTokens": 340, "totalTokens": 1540 },
  "sessionId": "20260101-120000-ab12cd",
  "aborted": false,
  "durationMs": 8421,
  "toolEvents": []
}
```

`--stream-json` emits newline-delimited records: `start`, `tool-start`, `tool-approval`,
`tool-approved`, `tool-denied`, `tool-result`, `usage`, `compaction`, `warning`, `result`, `error`.

**Headless runs are conservative.** With no interactive approver, any tool that needs approval is
denied. Opt in explicitly:

```bash
openagent -p "apply the migration" --permission-mode acceptEdits
openagent -p "run the tests" --auto-approve bash
openagent -p "do whatever it takes" --permission-mode bypass
```

`bypass` still honors `permissions.blockedBashPatterns`.

## Configuration

Configuration is YAML. Later layers win:

1. Built-in defaults
2. `~/.openagent/config.yaml` — global
3. `./.openagent/config.yaml` — project
4. `./.openagent.yaml` — project root
5. CLI flags and environment variables

An explicit `--config <path>` (or `OPENAGENT_CONFIG`) replaces the project layers but still merges
over the global file.

```yaml
version: 1

defaultProfile: default

providers:
  anthropic:
    type: anthropic
    apiKeyEnv: ANTHROPIC_API_KEY

profiles:
  default:
    provider: anthropic
    model: claude-sonnet-4-5
    maxSteps: 25
    temperature: 0.2

permissions:
  mode: default
  autoApprove: [read_file, list_dir, glob_files, grep_search]
  requireApproval: [write_file, edit_file, bash]

agent:
  maxSteps: 25
  contextWindow: 128000
  compaction:
    enabled: true
    threshold: 0.8
    keepRecentMessages: 8

sessions:
  enabled: true
  directory: ~/.openagent/sessions

mcpServers:
  docs:
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
```

Use environment interpolation for secrets:

```yaml
providers:
  my-gateway:
    type: openai-compatible
    baseURL: ${MY_GATEWAY_URL}
    apiKey: ${MY_GATEWAY_KEY}
```

`${VAR}` fails loudly when the variable is unset. `${VAR:-fallback}` supplies a default. `$${VAR}`
is an escaped literal.

Inspect the merged result without leaking secrets:

```bash
openagent config path
openagent config show
openagent config validate
```

Supported environment overrides: `OPENAGENT_CONFIG`, `OPENAGENT_PROFILE`, `OPENAGENT_PROVIDER`,
`OPENAGENT_MODEL`, `OPENAGENT_PERMISSION_MODE`, `OPENAGENT_LOG_LEVEL`.

See [docs/configuration.md](docs/configuration.md) for every field.

## Permissions

Approval decisions are applied in this order:

1. `permissions.blockedBashPatterns` deny — in **every** mode, including `bypass`.
2. Plan mode denies every non-read tool.
3. `bypass` allows the call.
4. `acceptEdits` allows write-category tools.
5. Per-server/per-tool auto-approve opt-ins (MCP and plugins).
6. Tools passed explicitly with `--auto-approve`.
7. Tools accepted with `[a]` earlier in the session.
8. `permissions.autoApproveBashPatterns` allow matching commands.
9. `permissions.requireApproval` and every `execute` tool prompt.
10. `permissions.autoApprove` allows listed tools.
11. Read tools are allowed; writes, network calls, and other tools prompt.

Modes:

| Mode | Behavior |
| --- | --- |
| `default` | Prompt for writes, shell commands, and anything risky. |
| `acceptEdits` | Auto-approve file writes; still prompt for shell and network. |
| `plan` | Read-only investigation; every mutating tool is denied. |
| `bypass` | Approve everything except the hard blocklist. |

Additional protections:

- Writes are confined to the workspace unless `permissions.allowOutsideWorkspace` is enabled.
- `.git/**` and `.openagent/**` are protected from writes by default.
- Symlinks cannot be used to escape the workspace.
- Shell commands run without a TTY, with a filtered environment, a timeout, and a killed process
  group. Output is capped.
- Sensitive files (`.env`, keys, `.ssh`) can be blocked from reads with `blockSensitiveReads`.

See [docs/permissions.md](docs/permissions.md) for the full model.

## Tools

Built-in tools:

| Tool | Category | Purpose |
| --- | --- | --- |
| `read_file` | read | Read numbered lines with offset/limit. |
| `list_dir` | read | Tree listing with depth and entry limits. |
| `glob_files` | read | Find files by glob, ignoring build directories. |
| `grep_search` | read | Ripgrep-backed content search with a JS fallback. |
| `write_file` | write | Create/overwrite a file atomically; returns a diff. |
| `edit_file` | write | Exact string replacement, unique match required by default. |
| `bash` | execute | Non-interactive shell with timeout and output caps. |

`edit_file` is deliberately strict: an ambiguous match fails instead of guessing, a missing match
fails, no-op edits fail, and writes are atomic with the original file mode preserved.

Disable tools globally or per run:

```yaml
tools:
  disabled: [bash]

profiles:
  readonly:
    provider: anthropic
    model: claude-sonnet-4-5
    tools:
      deny: [write_file, edit_file, bash]
```

```bash
openagent --disable-tool bash --disable-tool mcp__docs__search
```

See [docs/tools.md](docs/tools.md) for inputs, outputs, and safety behavior.

## MCP servers

openagent speaks the Model Context Protocol over **stdio**, **SSE**, and **streamable HTTP**. Remote
tools are exposed to the model as `mcp__<server>__<tool>` and participate in the normal permission
flow. Servers that advertise resources or prompts also expose `list_resources` / `read_resource` and
`list_prompts` / `get_prompt` tools under the same prefix.

```yaml
mcpServers:
  filesystem:
    transport: stdio
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
    env:
      LOG_LEVEL: warn

  docs:
    transport: streamable-http
    url: https://mcp.example.com/mcp
    headers:
      Authorization: Bearer ${MCP_TOKEN}
    timeoutMs: 30000
    autoApprove: false
```

- `autoApprove: true` skips prompts for that server's tools. The hard bash blocklist still applies.
- A broken server logs a warning and never prevents the CLI from starting.
- `--disable-mcp` skips all connections for one run.

See [docs/mcp.md](docs/mcp.md) for lifecycle and troubleshooting.

## Plugins

Plugins are local modules that add tools. They can export a plugin object, an array of tools, or a
factory function. Tools can use Zod schemas or JSON Schema.

```ts
// .openagent/plugins/word-count.mjs
export default {
  name: 'word-count',
  tools: [
    {
      name: 'count_words',
      description: 'Count words in a UTF-8 file inside the workspace.',
      category: 'read',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
      async execute(input, context) {
        const { readFile } = await import('node:fs/promises');
        const path = await import('node:path');
        const target = path.resolve(context.workspace, String(input.path));
        const text = await readFile(target, 'utf8');
        return `${text.trim().split(/\s+/).filter(Boolean).length} words`;
      },
    },
  ],
};
```

```yaml
tools:
  plugins:
    - ./.openagent/plugins/word-count.mjs
  pluginTimeoutMs: 60000
```

Plugins are validated at runtime. Invalid tools are skipped with a warning; a plugin crash never
takes down the CLI. Tool execution is bounded by `pluginTimeoutMs`.

See [docs/plugins.md](docs/plugins.md) for the full API.

## Sessions

Sessions are append-only JSONL files in `~/.openagent/sessions` by default. Each line is independently
valid, so an interrupted write cannot corrupt the whole history.

```bash
openagent sessions list
openagent sessions show 20260101-120000-ab12cd --messages
openagent --session 20260101-120000-ab12cd
openagent --continue
openagent --no-save
openagent sessions delete 20260101-120000-ab12cd --force
```

Compaction drops the middle of old conversations and inserts a factual summary, keeping recent
turns verbatim. The cut point is always a user-message boundary, so assistant tool calls stay next
to their results. Compaction runs automatically at `agent.compaction.threshold` of the context
window and can be triggered with `/compact`.

See [docs/sessions.md](docs/sessions.md) for the file format and compaction rules.

## CLI reference

```text
openagent [options] [prompt...]
openagent config path|init|show|validate
openagent models [provider] [--remote] [--json]
openagent sessions list|show|delete
```

Global options:

| Option | Description |
| --- | --- |
| `-c, --config <path>` | Explicit config file. |
| `--cwd <dir>` | Workspace for the run. |
| `--profile <name>` | Config profile. |
| `--provider <id>` / `--model <id>` | Override the profile. |
| `--permission-mode <mode>` | `default`, `acceptEdits`, `plan`, `bypass`. |
| `--auto-approve <tool>` | Approve a tool; repeatable or comma-separated. |
| `--disable-tool <tool>` | Remove a tool; repeatable or comma-separated. |
| `--disable-mcp` | Skip MCP connections. |
| `--temperature`, `--max-tokens`, `--max-steps`, `--context-window` | Sampling and loop limits. |
| `--system-prompt <text>` | Replace the profile system prompt. |
| `-p, --print <prompt>` | Run one headless prompt. |
| `--json` / `--stream-json` | Machine-readable output. |
| `--session <id>` / `--continue` / `--no-save` | Session control. |
| `--debug`, `--quiet` | Logging control. |

Exit codes: `0` success, `1` runtime failure, `2` usage/config error, `130` interrupted. Tool-level
permission denials are returned to the model as failed tool results; inspect `toolEvents` (JSON/CI)
when you need to distinguish them from successful runs.

## Documentation

- [Quick start](docs/quick-start.md)
- [Configuration reference](docs/configuration.md)
- [Providers and local models](docs/providers.md)
- [Permissions and safety](docs/permissions.md)
- [Tools](docs/tools.md)
- [MCP servers](docs/mcp.md)
- [Plugins](docs/plugins.md)
- [Sessions and compaction](docs/sessions.md)
- [Headless and CI usage](docs/headless.md)
- [Architecture](docs/architecture.md)
- [Troubleshooting](docs/troubleshooting.md)

Repository instructions for coding agents live in [AGENT.md](AGENT.md). A fully commented reference
config is in [examples/config.example.yaml](examples/config.example.yaml).

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run dev -- --help
```

Layout:

```text
src/
  cli.tsx                 CLI entry, subcommands, headless/TUI orchestration
  config/                 schema, defaults, layered loader
  providers/factory.ts    provider and model construction
  providers/opencode.ts   OpenCode V2 HTTP adapter
  tools/                  registry, permissions, filesystem, search, bash, MCP, plugins
  agent/                  streaming loop, prompts, compaction, sessions
  utils/usage.ts          AI SDK v7 ↔ legacy token-count adapter
  ui/                     Ink components, approval broker, theme
tests/                    config, agent, providers, sessions, tools, MCP, permissions
```

## Design principles

- **Explicit over implicit.** Unknown config keys fail; missing environment variables fail.
- **Safe defaults.** Deny when no approver exists; block destructive commands in every mode.
- **No stubs.** Every module is implemented; errors carry stable codes and actionable hints.
- **Provider-neutral.** Tool behavior and prompts do not depend on a specific vendor.
- **Testable internals.** Pure helpers (`applySearchReplace`, permission precedence, config merge)
  are unit-tested without network access.

## License

MIT
