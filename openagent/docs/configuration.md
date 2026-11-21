# Configuration reference

openagent uses YAML. All configuration is validated before any provider, tool, or filesystem access
happens. Unknown keys are rejected so typos fail loudly instead of silently falling back to defaults.

## File locations and precedence

Later layers win:

| Order | Layer | Path |
| --- | --- | --- |
| 1 | Built-in defaults | compiled into the CLI |
| 2 | Global | `~/.openagent/config.yaml` |
| 3 | Project | `./.openagent/config.yaml` |
| 4 | Project root | `./.openagent.yaml` |
| 5 | CLI flags and environment | command line |

`--config <path>` and `OPENAGENT_CONFIG` replace the project layers (3 and 4) but still merge over the
global file. If the explicit file does not exist, startup fails.

Merge semantics:

- Plain objects merge recursively.
- Arrays and scalars are replaced by the higher layer.
- `null` is treated as a normal value and will usually fail validation.
- Unsafe keys (`__proto__`, `constructor`, `prototype`) are ignored.

Check what was loaded:

```bash
openagent config path
openagent config validate
openagent config show        # merged and redacted
```

Generate a fully commented reference file:

```bash
openagent config init              # ./.openagent.yaml
openagent config init --force      # overwrite
openagent config init ~/my.yaml    # custom path
```

## Environment interpolation

String values support `bash`-style placeholders:

```yaml
baseURL: ${GATEWAY_URL}
apiKey: ${GATEWAY_KEY}
model: ${MODEL_NAME:-claude-sonnet-4-5}
literal: $${NOT_EXPANDED}
```

- `${VAR}` throws a `ConfigError` when the variable is unset.
- `${VAR:-fallback}` uses the fallback.
- `$${VAR}` produces the literal text `${VAR}`.
- Interpolation happens before validation and applies to every string in the file.

Prefer `apiKeyEnv` over `apiKey` so secrets never land in a committed config:

```yaml
providers:
  anthropic:
    type: anthropic
    apiKeyEnv: ANTHROPIC_API_KEY
```

## Environment variable overrides

| Variable | Equivalent |
| --- | --- |
| `OPENAGENT_CONFIG` | `--config <path>` |
| `OPENAGENT_PROFILE` | `--profile <name>` |
| `OPENAGENT_PROVIDER` | `--provider <id>` |
| `OPENAGENT_MODEL` | `--model <id>` |
| `OPENAGENT_PERMISSION_MODE` | `--permission-mode <mode>` |
| `OPENAGENT_LOG_LEVEL` | `--debug` / `--quiet` (without the process-wide effect) |

CLI flags win over environment variables. `--auto-approve` and `--disable-tool` add to their
environment-derived lists.

## Top-level keys

| Key | Type | Default | Purpose |
| --- | --- | --- | --- |
| `version` | `1` | `1` | Schema version. |
| `$schema` | string | — | Optional editor schema URL. |
| `defaultProfile` | string | `default` | Profile used when none is specified. Must exist. |
| `providers` | map | built-in set | Provider definitions. |
| `profiles` | map | built-in set | Model/profile definitions. |
| `permissions` | object | see below | Approval and sandbox policy. |
| `agent` | object | see below | Loop, retry, and compaction settings. |
| `sessions` | object | see below | Session persistence. |
| `prompts` | object | see below | System prompt and instruction files. |
| `ui` | object | see below | TUI appearance. |
| `tools` | object | see below | Built-in tool disabling and plugins. |
| `mcpServers` | map | `{}` | MCP server definitions. |
| `logLevel` | enum | `warn` | `silent`, `error`, `warn`, `info`, `debug`. |
| `logFile` | string | — | Interactive log path. Defaults to `~/.openagent/logs/openagent.log`. |

## `providers`

Each key is a provider id used by profiles.

| Field | Type | Notes |
| --- | --- | --- |
| `type` | enum | `openai`, `anthropic`, `google`, `ollama`, `openai-compatible`, `openrouter`, `vllm`, `lmstudio`, `opencode`. |
| `baseURL` | URL | Optional for built-ins, **required** for `openai-compatible`. |
| `apiKey` | string | Inline key. Do not commit. |
| `apiKeyEnv` | string | Environment variable holding the key. |
| `headers` | map | Extra HTTP headers. |
| `models` | string[] | Suggestions for `openagent models`; also used by remote listing fallback. |
| `defaultModel` | string | Used when `--provider` changes the provider without `--model`. |
| `requiresApiKey` | boolean | Override key requirement. Defaults to true for cloud types. |
| `compatibility` | enum | Deprecated and ignored by AI SDK v7; retained so older config files still load. |
| `organization` | string | OpenAI organization. |
| `project` | string | OpenAI project. |
| `timeoutMs` | integer | Per-request socket timeout, max 600000. |

Rules:

- `apiKey` and `apiKeyEnv` are mutually exclusive.
- If `apiKeyEnv` is set, that variable **must** exist, even when `requiresApiKey: false`.
- Local providers (`ollama`, `vllm`, `lmstudio`, `opencode`) default to `requiresApiKey: false`.
- OpenCode reads `OPENCODE_BASE_URL` (highest precedence), `OPENCODE_PASSWORD`, and `apiKeyEnv`.
- `openai-compatible` with no `baseURL` fails validation.

## `profiles`

A profile binds a provider and model to sampling and loop settings.

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `description` | string | — | Human-readable label. |
| `provider` | string | required | Must exist in `providers`. |
| `model` | string | required | Model id passed to the provider. |
| `temperature` | number | — | 0–2. |
| `topP` | number | — | 0–1. |
| `maxTokens` | integer | — | Max tokens per model step. |
| `maxSteps` | integer | `agent.maxSteps` | 1–200. |
| `contextWindow` | integer | `agent.contextWindow` | Used for compaction and the header. |
| `compactionThreshold` | number | `agent.compaction.threshold` | 0.2–1. |
| `systemPrompt` | string | — | Appended as a profile-level instruction block. |
| `tools.allow` | string[] | `[]` | If non-empty, only these tools are enabled. |
| `tools.deny` | string[] | `[]` | Removed after the allow filter. |
| `permissionMode` | enum | `permissions.mode` | Per-profile mode override. |

`tools.allow` and `tools.deny` apply to built-ins, MCP tools, and plugins. `deny` wins.

```yaml
profiles:
  readonly:
    provider: anthropic
    model: claude-sonnet-4-5
    permissionMode: plan
    tools:
      deny: [write_file, edit_file, bash]
```

## `permissions`

| Field | Type | Default |
| --- | --- | --- |
| `mode` | enum | `default` |
| `autoApprove` | string[] | `read_file`, `list_dir`, `glob_files`, `grep_search` |
| `requireApproval` | string[] | `write_file`, `edit_file`, `bash` |
| `blockedBashPatterns` | string[] | destructive-command blocklist |
| `autoApproveBashPatterns` | string[] | `[]` |
| `allowOutsideWorkspace` | boolean | `false` |
| `protectedPaths` | string[] | `.git/**`, `.openagent/**` |
| `sensitivePaths` | string[] | `.env`, keys, `.ssh`, … |
| `blockSensitiveReads` | boolean | `false` |
| `maxFileSizeBytes` | integer | `1000000` (max 50 MB) |
| `maxBashTimeoutMs` | integer | `120000` (max 1 hour) |
| `maxToolOutputBytes` | integer | `50000` (max 5 MB) |
| `envAllowlist` | string[] | `PATH`, `HOME`, `USER`, … |
| `env` | map | `{}` |

All regex lists are validated at load time. Invalid regexes fail startup with the offending index.

Default blocked patterns cover:

- `rm -rf /`, `rm -rf ~`, `rm -rf $HOME`, `rm -rf *`
- fork bombs
- `mkfs`, raw `dd`/redirect writes to block devices
- `shutdown`, `reboot`, `poweroff`, `halt`
- recursive `chmod 777 /` and `chown -R … /`
- `sudo`
- `curl … | sh` / `wget … | sh`-style remote execution

`blockedBashPatterns` are checked against both the raw command and a whitespace-normalized form.
`autoApproveBashPatterns` only apply to the `bash` tool and only after the blocklist and plan mode.

See [permissions.md](permissions.md) for the decision order.

## `agent`

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `maxSteps` | integer | `25` | 1–200. |
| `contextWindow` | integer | `128000` | Default when a profile omits it. |
| `compaction.enabled` | boolean | `true` | |
| `compaction.threshold` | number | `0.8` | Fraction of context that triggers compaction. |
| `compaction.keepRecentMessages` | integer | `8` | 2–50 messages kept verbatim. |
| `compaction.provider` | string | — | Optional summarizer provider. |
| `compaction.model` | string | — | Optional summarizer model. Falls back to the active model. |
| `compaction.maxSummaryTokens` | integer | `1500` | |
| `retry.maxRetries` | integer | `2` | 0–10. |
| `retry.initialDelayMs` | integer | `1000` | Exponential backoff base. |
| `retry.maxDelayMs` | integer | `8000` | |
| `requestTimeoutMs` | integer | `300000` | Overall provider request timeout. |
| `maxToolFailures` | integer | `5` | Stop a run after this many failed tool results. |

Retries happen only before any text or tool call has been emitted. If a stream has started producing
output, a failed request is reported instead of retried, to avoid duplicated side effects.

## `sessions`

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | When false, `--session` and `--continue` are rejected. |
| `directory` | string | `~/.openagent/sessions` | Expanded and created on demand. |
| `autoSave` | boolean | `true` | When false, new runs are not persisted; explicit resume still works. |

## `prompts`

| Field | Type | Default |
| --- | --- | --- |
| `append` | string | `''` |
| `instructionFiles` | string[] | `AGENT.md`, `CLAUDE.md`, `.openagent/AGENT.md` |
| `loadParentInstructions` | boolean | `true` |
| `maxInstructionBytes` | integer | `32000` |
| `includeEnvironment` | boolean | `true` |

Instruction files are discovered from `~/.openagent/AGENT.md` and from the workspace and its parents,
most general first. The nearest instructions therefore come last and take precedence in the prompt.

## `ui`

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `theme` | enum | `auto` | `dark`, `light`, `auto`. |
| `showTokenUsage` | boolean | `true` | Show context percentage and token count in the header. |
| `showToolDetails` | enum | `collapsed` | `collapsed` or `expanded`. |
| `maxVisibleMessages` | integer | `200` | 10–2000 visible entries. |
| `diffContext` | integer | `3` | Diff context lines, 0–20. |
| `animations` | boolean | `true` | Spinners and streaming indicators. |

## `tools`

| Field | Type | Default |
| --- | --- | --- |
| `disabled` | string[] | `[]` |
| `plugins` | string[] | `[]` |
| `pluginTimeoutMs` | integer | `60000` |

`plugins` accepts relative paths, absolute paths, `~` paths, or package names. See
[plugins.md](plugins.md).

## `mcpServers`

Each key is a server name.

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `transport` | enum | `stdio` | `stdio`, `sse`, or `streamable-http`. |
| `enabled` | boolean | `true` | |
| `command` | string | — | Required for stdio. |
| `args` | string[] | `[]` | |
| `cwd` | string | workspace | Resolved relative to the workspace. |
| `url` | URL | — | Required for `sse` and `streamable-http`. |
| `headers` | map | `{}` | HTTP request headers. |
| `env` | map | `{}` | Extra env for stdio servers. |
| `timeoutMs` | integer | `30000` | Connect and call timeout. |
| `autoApprove` | boolean | `false` | Skip prompts for this server's tools. |

See [mcp.md](mcp.md).

## `logLevel` and `logFile`

`logLevel` applies to both modes. Headless logs go to stderr. Interactive logs always go to a file so
Ink's terminal rendering is not corrupted. Override the path with `logFile` or run with `--debug` /
`--quiet`.

## Complete example

See [../examples/config.example.yaml](../examples/config.example.yaml). Validate any file with:

```bash
openagent config validate --config examples/config.example.yaml
```
