# Quick start

This guide takes you from a clean checkout to a working interactive session and a headless run.

## 1. Requirements

- Node.js 20 or newer (`node --version`)
- A provider key, or a local model server such as Ollama

## 2. Install

From the repository root:

```bash
npm install
npm run build
npm link        # optional: exposes the global `openagent` command
```

Without linking, use `node dist/cli.js` or `npm run dev --`.

```bash
openagent --version
openagent --help
```

## 3. Configure a provider

Export a key for any built-in provider:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
# or
export OPENAI_API_KEY=sk-...
# or
export GOOGLE_GENERATIVE_AI_API_KEY=...
# or
export OPENROUTER_API_KEY=...
```

Then pick a profile:

```bash
openagent --profile default      # anthropic/claude-sonnet-4-5
openagent --profile fast         # anthropic/claude-haiku-4-5
openagent --profile openai       # openai/gpt-5
openagent --profile google       # google/gemini-2.5-pro
openagent --profile openrouter   # anthropic/claude-sonnet-4.5
openagent --profile opencode     # via a running OpenCode server
```

### Using a local model instead

Start [Ollama](https://ollama.com/) and pull a coding model:

```bash
ollama pull qwen2.5-coder:7b
openagent --profile local
```

The `local` profile uses `http://localhost:11434/v1` and a 32k context window. No API key is
required. See [providers.md](providers.md) for vLLM, LM Studio, and OpenCode.

To use models routed by a running OpenCode server:

```bash
export OPENCODE_BASE_URL="$(opencode service status)"
export OPENCODE_PASSWORD=...     # if your server requires a password
openagent --profile opencode
```

The OpenCode profile is text-only; openagent tools are not forwarded to the server.

## 4. Create a project config (optional but recommended)

```bash
cd /path/to/your/project
openagent config init
```

This writes `./.openagent.yaml` with every option and comments. Validate it:

```bash
openagent config validate
openagent config show          # merged view, secrets redacted
```

You can also start from [../examples/config.example.yaml](../examples/config.example.yaml).

## 5. Start the interactive UI

```bash
openagent
```

Try:

```text
Summarize this repository and identify the entry points.
```

The agent reads files freely. When it wants to write a file or run a command, an approval prompt
appears:

```text
[y] Approve   [n] Deny   [a] Always allow this tool in this session
```

Keybindings:

- `Esc` interrupts the active request.
- `Ctrl+C` interrupts, or exits when idle.
- `Ctrl+O` expands/collapses tool output.
- `Ctrl+L` clears the visible transcript.

Slash commands: `/help`, `/compact`, `/clear`, `/tools`, `/session`, `/exit`.

## 6. Run headlessly

```bash
openagent -p "list the top-level directories and explain them"
openagent -p "fix the failing tests" --permission-mode acceptEdits
git diff | openagent "review this diff for bugs"
```

Machine-readable output:

```bash
openagent -p "summarize the architecture" --json
openagent -p "refactor the parser" --stream-json
```

Headless runs have **no approver**, so mutating tools are denied by default. Enable them explicitly
with `--permission-mode acceptEdits`, `--permission-mode bypass`, or `--auto-approve <tool>`.

## 7. Resume work later

Sessions are saved automatically:

```bash
openagent sessions list
openagent --continue
openagent --session 20260101-120000-ab12cd
```

Use `--no-save` for a throwaway run.

## 8. Next steps

- [Configuration reference](configuration.md)
- [Providers and local models](providers.md)
- [Permissions and safety](permissions.md)
- [Tools](tools.md)
- [MCP servers](mcp.md)
- [Plugins](plugins.md)
- [Headless and CI usage](headless.md)
- [Troubleshooting](troubleshooting.md)
