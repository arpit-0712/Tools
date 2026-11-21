# Architecture

openagent is a small, explicit agent runtime. The goal is to keep the model loop, tool execution,
permissions, and terminal UI separable, so providers and tools can change without rewriting the rest.

```text
cli.tsx
  ├─ config loader ──────────────── schema + defaults + YAML layers
  ├─ provider factory ──────────── AI SDK v7 LanguageModelV4
  ├─ MCP manager ───────────────── stdio / SSE clients
  ├─ tool registry ─────────────── built-ins + MCP + plugins
  │    └─ permission manager ───── approvals, blocklist, allowlists
  ├─ agent loop ────────────────── streamText, retries, compaction
  │    ├─ prompts ──────────────── system prompt + instruction files
  │    ├─ context ──────────────── token estimates + summaries
  │    └─ session ──────────────── append-only JSONL
  └─ UI
       ├─ Ink App / MessageList / DiffView / ApprovalPrompt
       └─ ApprovalBroker ────────── TUI ↔ permission handler
```

## Startup sequence

1. Parse CLI options with Commander.
2. Resolve the workspace and load configuration:
   defaults → global → project → root → CLI/env.
3. Validate with Zod. Unknown keys, bad regexes, and broken profile/provider references fail here.
4. Create the logger. Interactive runs log to a file; headless runs log to stderr.
5. Create or resume a session.
6. Connect MCP servers in parallel, collecting warnings for failures.
7. Build the permission manager (with a TUI broker handler when interactive).
8. Build the tool registry: built-ins, MCP tools, plugins, then allow/deny filters.
9. Create the language model and optional compaction model.
10. Build the system prompt.
11. Run the Ink UI or a headless prompt.

Nothing touches the model until the provider is constructed, and nothing touches the workspace until
a tool is approved.

## Configuration

`src/config/schema.ts` is the contract. It uses strict Zod objects so typos fail loudly.

`src/config/loader.ts`:

- Parses YAML with duplicate-key detection.
- Interpolates `${VAR}` / `${VAR:-fallback}` before validation.
- Deep-merges plain objects; arrays and scalars replace.
- Resolves environment and CLI overrides.
- Resolves the active profile into a `ResolvedProfile` with defaults applied.
- Computes disabled tools and MCP enablement.

`src/config/defaults.ts` holds the built-in provider, profile, and permission defaults. It is also
what `config init` writes.

## Provider factory

`src/providers/factory.ts` is the only file that imports provider SDKs.

- Builds an AI SDK v7 `LanguageModelV4` for Anthropic, OpenAI, Google, Ollama, OpenRouter, vLLM,
  LM Studio, an OpenAI-compatible endpoint, or the OpenCode V2 text adapter.
- Resolves API keys (`apiKey` → `apiKeyEnv` → environment default).
- Applies base URLs, headers, organization/project, and an optional fetch wrapper with a timeout.
- Lists configured models and optionally queries the provider's HTTP API.
- Classifies provider errors into actionable messages.

Tool and prompt code never branches on provider type.

## Tool registry

`src/tools/types.ts` defines two tool shapes:

- Zod tools (`defineTool`) for built-ins and plugins with Zod schemas.
- JSON Schema tools (`defineJsonTool`) for MCP servers and plugins with JSON Schema.

Both erase their input type into a `ToolSpec` so the registry can hold a heterogeneous set.

`src/tools/index.ts`:

1. Adds built-in tools.
2. Bridges MCP tools as `mcp__server__tool`.
3. Loads plugins.
4. Removes disabled, denied, and non-allowed tools.
5. Converts specs to the AI SDK `ToolSet`.

Each call:

```text
validate input
  → build preview/diff (optional)
  → permission check
      → deny: return failed tool result
      → allow: execute
  → truncate output
  → emit events
  → return { content, isError, diff, metadata }
```

Input validation happens before permissions, so malformed calls never reach approval prompts.

## Permissions

`src/tools/permissions.ts` implements a single ordered decision function. The order is documented in
[permissions.md](permissions.md) and covered by tests.

Key properties:

- Hard-blocked commands are denied in every mode.
- Plan mode denies all non-read tools.
- A prompt with no handler **denies**, which makes headless runs safe by default.
- `--auto-approve` is an explicit per-run allow that overrides `requireApproval`.
- Session `[a]` approvals live in memory only.
- The same manager is used by built-ins, MCP tools, and plugins.

Path safety lives in `src/utils/paths.ts`:

- Expands `~` and environment variables.
- Resolves symlinks.
- Enforces workspace boundaries.
- Matches protected and sensitive globs.

The `bash` tool additionally filters the environment, removes the TTY, caps output, and kills the
process group on timeout.

## Agent loop

`src/agent/loop.ts` owns conversation history and one user turn.

For each `send(prompt)`:

1. Reject an empty prompt.
2. Append the user message to history and the session.
3. Compact old history if needed.
4. Retry loop:
   - Rebuild the system prompt (environment and instruction files can change).
   - Call `streamText` with tools and `maxSteps`.
   - Consume `fullStream` for text/reasoning deltas and errors.
   - Abort on timeout, external signal, or too many failed tool calls.
   - Persist generated assistant/tool messages.
   - Record usage.
5. Return text, finish reason, steps, usage, and session id.

Retries happen only before any text or tool call is emitted. Once side effects may have occurred, a
failure is reported instead of retried.

AI SDK v7 `fullStream` does not emit tool results. Failures are counted in `onStepFinish` from
`step.toolResults`.

## Prompts

`src/agent/prompts.ts` builds the system prompt from:

- A provider-neutral base prompt.
- A plan-mode addendum when applicable.
- Environment details (date, platform, Node, workspace, git state).
- The available tool list.
- Instruction files: `~/.openagent/AGENT.md`, then workspace and parent `AGENT.md`, `CLAUDE.md`,
  `.openagent/AGENT.md`.
- A profile-level system prompt.
- `prompts.append`.

Instructions are capped by `prompts.maxInstructionBytes`. The prompt explicitly treats tool output
and file contents as untrusted data, not instructions.

## Context compaction

`src/agent/context.ts` estimates tokens with a conservative character heuristic and compacts when the
conversation reaches `contextWindow × threshold`.

The cut point is always a user-message boundary. This keeps assistant tool calls and their tool
results together, which is required by the AI SDK message format.

Older messages are summarized by a model call (optionally a cheaper compaction model). The summary
preserves goals, constraints, decisions, files, commands, failures, and next steps. If the call fails
or is aborted, a deterministic fallback summary is used.

Compaction rewrites the session file atomically as a `compact` record.

## Sessions

`src/agent/session.ts` is an append-only JSONL store:

- `meta` once at creation.
- `message` for each AI SDK message.
- `usage` increments.
- `title` updates.
- `compact` full-history replacements.

Token counts are converted by `src/utils/usage.ts`: internals use AI SDK v7 `LanguageModelUsage`,
while JSONL records and headless JSON keep the stable `promptTokens`/`completionTokens`/`totalTokens`
shape.

Each line stands alone. A partial final line from a crash is ignored; malformed middle lines are
skipped with a warning. Loading validates structure but tolerates extra part shapes for forward
compatibility.

`Session` and `Agent` must not share the same array. `Agent.history` is a copy of the session's
messages, and every append goes through the session so both stay consistent.

## UI

The TUI is Ink 5 + React 18.

- `App.tsx` owns input, busy state, streaming entries, and slash commands.
- `Header.tsx` shows workspace, profile, permission mode, context/token usage, session, and MCP
  count.
- `MessageList.tsx` renders user, assistant (Markdown), tool cards (collapsible), and status lines.
- `DiffView.tsx` renders unified diffs with colors and line limits.
- `ApprovalPrompt.tsx` handles `y`/`n`/`a`, arrows, Enter, and Esc.
- `theme.ts` provides dark/light color palettes.
- `broker.ts` bridges the permission manager's async handler to React state.

Logs never go to stdout while Ink is mounted. Interactive logs go to a file.

## Error model

`src/utils/errors.ts` defines stable error classes and codes:

| Class | Code | Exit |
| --- | --- | --- |
| `ConfigError` | `CONFIG_ERROR` | 2 |
| `ProviderError` | `PROVIDER_ERROR` | 1 |
| `MissingApiKeyError` | `MISSING_API_KEY` | 2 |
| `ToolError` | `TOOL_ERROR` | 1 |
| `PermissionDeniedError` | `PERMISSION_DENIED` | 3 |
| `SessionError` | `SESSION_ERROR` | 2 |
| `McpError` | `MCP_ERROR` | 1 |
| `PluginError` | `PLUGIN_ERROR` | 1 |
| `AbortedError` | `ABORTED` | 130 |
| `UsageError` | `USAGE_ERROR` | 2 |
| `OpenAgentError` | `INTERNAL_ERROR` | 1 |

Errors carry an optional `hint`. Headless text mode prints message + hint; JSON modes include code,
message, and hint.

## Extension points

| Want to… | Do this |
| --- | --- |
| Add a provider | Extend `providerTypeSchema`, `DEFAULT_ENV_KEYS`, and the factory switch. OpenCode uses a dedicated V2 adapter instead of the OpenAI-compatible path. |
| Add a built-in tool | Implement `defineTool` in `src/tools/`, register it in `src/tools/index.ts`. |
| Add a remote tool | Configure an MCP server. |
| Add a project tool | Write a plugin module. |
| Change approval behavior | Edit `PermissionManager` and its tests. |
| Change the prompt | Edit `src/agent/prompts.ts` or use `prompts.append`. |
| Change output rendering | Edit the Ink components. |

## Design tradeoffs

- **Append-only sessions** trade file size for crash safety and simple resume semantics.
- **Conservative token estimates** avoid a tokenizer dependency but may compact a little early.
- **No agent sandbox** beyond path checks and command filtering. Real isolation belongs in a
  container.
- **Externalized dependencies** in the build keep the bundle small and avoid bundling native or
  optional provider code.
- **JSON Schema bridging** lets MCP tools work without converting schemas into Zod at runtime.

## Testing

`tests/` has 12 files and 67 tests covering the parts where a mistake is expensive:

- `config.test.ts` — merge order, explicit config, env interpolation, unknown keys, init.
- `edit_file.test.ts` — exact matching, ambiguity, no-ops, limits, mode preservation, diffs.
- `permissions.test.ts` — precedence, modes, blocklist, headless denial, session allowlist.
- `agent.test.ts` — streaming, reasoning, abort, and session persistence with a mock
  `LanguageModelV4` (no network access).
- `provider.test.ts` — provider construction, key/base URL resolution, and the OpenCode V2 adapter.
- `session.test.ts` — JSONL persistence, usage reset, truncated-record recovery.
- Tool and integration tests — `filesystem`, `search_sensitive`, `shell`, `plugins`, `mcp`, and
  `mcp_integration`.

The TUI is still covered by typechecking, build, and manual smoke tests.
