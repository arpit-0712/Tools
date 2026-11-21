# MCP servers

openagent is a [Model Context Protocol](https://modelcontextprotocol.io/) client. It supports
**stdio** servers (local processes), **SSE** servers, and **streamable HTTP** servers. MCP tools
become normal agent tools with the prefix `mcp__<server>__<tool>`. Servers that advertise resources or
prompts also expose meta-tools for those features (see [Resources and prompts](#resources-and-prompts)).

## Configuration

```yaml
mcpServers:
  filesystem:
    transport: stdio
    command: npx
    args:
      - '-y'
      - '@modelcontextprotocol/server-filesystem'
      - '.'
    cwd: .
    env:
      LOG_LEVEL: warn
    timeoutMs: 30000
    autoApprove: false

  docs:
    transport: streamable-http
    url: https://mcp.example.com/mcp
    headers:
      Authorization: Bearer ${MCP_TOKEN}
    timeoutMs: 30000
    autoApprove: false
```

Fields:

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `transport` | `stdio` / `sse` / `streamable-http` | `stdio` | |
| `enabled` | boolean | `true` | Disabled servers are never started. |
| `command` | string | — | Required for stdio. |
| `args` | string[] | `[]` | |
| `cwd` | string | workspace | Resolved relative to the workspace. |
| `url` | URL | — | Required for `sse` and `streamable-http`. |
| `headers` | map | `{}` | HTTP request headers. |
| `env` | map | `{}` | Extra env for stdio. |
| `timeoutMs` | integer | `30000` | Connect and call timeout. |
| `autoApprove` | boolean | `false` | Skip approval for this server's tools. |

## stdio transport

The server is started as a child process:

- `command` and `args` are passed directly; no shell is involved.
- `cwd` defaults to the workspace.
- The environment is built from `permissions.envAllowlist`, then `permissions.env`, then the
  server's `env`.
- stderr is captured and logged at debug level; it never corrupts the TUI.
- The process is closed when openagent exits.

Relative `cwd` values are resolved against the workspace. A stdio server with no `command` is
rejected by config validation.

## SSE transport

The server is reached over HTTP:

- The `url` must be the SSE endpoint.
- `headers` are sent with requests (for example `Authorization`).
- `timeoutMs` applies to the connection and each call.

## Streamable HTTP transport

Current MCP servers use the streamable HTTP transport:

```yaml
mcpServers:
  docs:
    transport: streamable-http
    url: https://mcp.example.com/mcp
    headers:
      Authorization: Bearer ${MCP_TOKEN}
```

- `url` is the streamable HTTP endpoint (usually ending in `/mcp`).
- `headers` are sent with every request.
- `timeoutMs` applies to the connection and each call. SSE is still supported for older servers.

Do not put secrets directly in a committed config. Use `${VAR}` or `${VAR:-fallback}` interpolation
and keep the value in the environment.

## Tool naming

MCP tool names are sanitized and prefixed:

```text
mcp__<sanitized-server>__<sanitized-tool>
```

Characters outside `A-Za-z0-9_-` become `_`, and the full name is capped at 64 characters. When a
name has to be truncated, a short hash of the untruncated name is appended so distinct tools keep
distinct identifiers. This keeps names valid across providers.

Examples:

- `mcp__filesystem__read_file`
- `mcp__docs__search`
- `mcp__github__create_issue`

Disable a specific tool per run:

```bash
openagent --disable-tool mcp__github__create_issue
```

Or deny it in a profile:

```yaml
profiles:
  readonly:
    provider: anthropic
    model: claude-sonnet-4-5
    tools:
      deny: [mcp__github__create_issue]
```

## Resources and prompts

The Model Context Protocol also defines resources (documents, records, files exposed by the server)
and prompts (reusable templates). openagent turns these into tools when the server advertises the
corresponding capability:

| Tool | Inputs | Purpose |
| --- | --- | --- |
| `mcp__<server>__list_resources` | `cursor?` | List resources with URIs and MIME types. |
| `mcp__<server>__read_resource` | `uri` | Read a resource by URI. |
| `mcp__<server>__list_prompts` | `cursor?` | List prompt templates and their arguments. |
| `mcp__<server>__get_prompt` | `name`, `arguments?` | Render a prompt template. |

These tools use the `read` category and the same permission flow as other tools. Pagination cursors
returned by `list_resources` / `list_prompts` can be passed back to fetch the next page.

## Permissions

MCP tools use the same permission manager as built-ins:

- `autoApprove: false` (default): the tool prompts in `default` mode. In headless mode it is denied
  unless `--auto-approve` or a broader mode is used.
- `autoApprove: true`: the server's tools are allowed without prompting.
- `--auto-approve mcp__docs__search`: approve one MCP tool for a run.
- Plan mode denies MCP tools with a non-read category.
- `tools.deny` and `--disable-tool` remove tools entirely.

The hard bash blocklist applies to the built-in `bash` tool. An MCP server that executes commands on
its own is trusted code; configure `autoApprove` accordingly.

## Lifecycle

On startup:

1. Enabled servers are connected in parallel.
2. Each connection is best-effort: a failure produces a warning and does not stop the CLI.
3. Tools are listed once and registered.
4. Advertised resource and prompt capabilities add their meta-tools.
5. Duplicate tool names from the same server keep the first entry and log a warning.

The TUI header shows the number of connected MCP servers. Headless mode reports connection warnings
on stderr and in `--stream-json` `warning` records.

`--disable-mcp` skips all connections for one run:

```bash
openagent --disable-mcp -p "work only with local files"
```

## Result handling

MCP results are converted into text for the model:

- Text content is included verbatim.
- Images and audio become `[image: mime/type]` / `[audio: mime/type]` markers.
- Embedded text resources include their URI and text.
- Binary resources report their URI and base64 length.
- Resource links report their URI.
- `structuredContent` is appended as formatted JSON.

An MCP tool error (`isError: true`) is returned to the model as a failed tool result.

## Security notes

- Treat every MCP server as code running with your privileges. Pin package versions and review
  third-party servers.
- Prefer stdio servers with explicit `command`/`args` over `npx` in sensitive environments.
- Keep `autoApprove: false` unless the server is fully trusted.
- Use `headers` with environment interpolation for tokens; never commit them.
- Network MCP servers are subject to your normal egress controls.

## Examples

### Filesystem

```yaml
mcpServers:
  filesystem:
    transport: stdio
    command: npx
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.']
```

### GitHub

```yaml
mcpServers:
  github:
    transport: stdio
    command: npx
    args: ['-y', '@modelcontextprotocol/server-github']
    env:
      GITHUB_PERSONAL_ACCESS_TOKEN: ${GITHUB_TOKEN}
```

Note: the server env only receives variables listed in `permissions.envAllowlist` plus explicit
`env`. The explicit `env` map above is what passes the token.

### Remote documentation server

```yaml
mcpServers:
  docs:
    transport: sse
    url: https://mcp.example.com/sse
    headers:
      Authorization: Bearer ${DOCS_MCP_TOKEN}
    timeoutMs: 20000
```

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Server "failed to connect" | Command exists, args are correct, `cwd` is valid. |
| Connected but no tools | The server returned an empty tool list; check its logs. |
| Tool calls denied | Permission mode, `autoApprove`, or `--auto-approve`. |
| SSE 401/403 | Headers and token interpolation. |
| Timeout | Raise `timeoutMs` or check the server's health. |
| TUI corruption | MCP stderr is captured; run with `--debug` and inspect the log file. |

For connection diagnostics:

```bash
openagent --debug
```

Then inspect `~/.openagent/logs/openagent.log` or set `logFile` in config.
