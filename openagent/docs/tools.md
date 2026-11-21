# Tools

openagent exposes a small, safe set of built-in tools. Each tool has a Zod schema, a permission
category, a human-readable preview, and structured output. The agent is instructed to prefer
dedicated tools over shell commands.

| Tool | Category | Requires approval |
| --- | --- | --- |
| `read_file` | read | No |
| `list_dir` | read | No |
| `glob_files` | read | No |
| `grep_search` | read | No |
| `write_file` | write | Yes (unless `acceptEdits`/`bypass`) |
| `edit_file` | write | Yes (unless `acceptEdits`/`bypass`) |
| `bash` | execute | Yes |

## `read_file`

Reads a UTF-8 text file and returns numbered lines.

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `path` | string | required | Workspace-relative or absolute. |
| `offset` | integer | `1` | First line, 1-based. |
| `limit` | integer | `2000` | Max 5000 lines. |

Behavior:

- Refuses directories.
- Refuses files larger than `permissions.maxFileSizeBytes`; returns the first chunk with a note.
- Rejects binary files.
- Reports omitted lines before and after the selected range.
- When `blockSensitiveReads` is enabled, sensitive paths (`.env`, keys, `.ssh`, …) are refused.
  The same protection applies to `grep_search` content results.

## `list_dir`

Returns a tree of a directory.

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `path` | string | `.` | Directory to list. |
| `depth` | integer | `2` | 1–6. |
| `include_hidden` | boolean | `false` | Include dotfiles. |
| `max_entries` | integer | `500` | 1–5000. |

Dependency and build directories (`node_modules`, `.git`, `dist`, `build`, `coverage`, `.next`,
`.venv`, `target`, `vendor`, …) are always skipped. Directories sort before files.

## `glob_files`

Finds files by glob pattern.

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `pattern` | string | required | For example `src/**/*.ts`. |
| `path` | string | `.` | Directory to search from. |
| `ignore` | string[] | `[]` | Extra exclusions. |
| `include_hidden` | boolean | `false` | Include dotfiles. |
| `max_results` | integer | `200` | 1–2000. |

- Returns workspace-relative paths sorted alphabetically.
- Does not follow symlinks.
- Skips the default ignore set (`node_modules`, `.git`, `dist`, `coverage`, …).
- Filters out paths outside the workspace unless `allowOutsideWorkspace` is enabled.
- Reports the total match count when results are capped.

## `grep_search`

Searches file contents. Uses `ripgrep` when available and falls back to a pure-JS scanner.

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `pattern` | string | required | Regex, or literal text with `fixed_strings`. |
| `path` | string | `.` | File or directory. |
| `glob` | string | — | Filter, for example `*.ts` or `src/**`. |
| `ignore_case` | boolean | `false` | |
| `fixed_strings` | boolean | `false` | Treat pattern literally. |
| `include_hidden` | boolean | `false` | |
| `max_results` | integer | `100` | 1–1000. |

Returns `path:line: text` entries. Binary files are skipped. Invalid regexes fail with an actionable
tool error. When `permissions.blockSensitiveReads` is enabled, matches inside `permissions.sensitivePaths`
are filtered out and the result reports how many were hidden.

## `write_file`

Creates or overwrites a file.

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `path` | string | required | |
| `content` | string | required | Full file content. |
| `create_dirs` | boolean | `true` | Create missing parents. |

Behavior:

- Refuses directories and protected paths.
- Enforces `permissions.maxFileSizeBytes`.
- Writes atomically through a unique temporary file and rename.
- Preserves an existing file's mode.
- Returns a unified diff and `+additions/-deletions` stats.
- A no-op overwrite returns "No changes" without touching the file.
- Requires approval unless the mode is `acceptEdits` or `bypass`.

For targeted changes, prefer `edit_file`: it is safer and produces a smaller diff.

## `edit_file`

Replaces an exact string in a file.

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `path` | string | required | |
| `old_string` | string | required | Exact text, including indentation. |
| `new_string` | string | required | Empty string deletes the match. |
| `replace_all` | boolean | `false` | Replace every occurrence. |

Strictness is deliberate:

- An empty `old_string` is rejected.
- Identical `old_string` and `new_string` are rejected.
- Zero matches fail with a hint to re-read the file or use `write_file`.
- Multiple matches fail unless `replace_all` is true, and the error lists the line numbers.
- The replacement is literal; no regex or escape processing.
- Newlines, indentation, and Unicode are preserved byte-for-byte.
- The file must fit in `permissions.maxFileSizeBytes`.
- Writes are atomic and preserve the existing file mode.
- Returns a unified diff, replacement count, and match line numbers.

Example model input:

```json
{
  "path": "src/config/loader.ts",
  "old_string": "const timeout = 1000;",
  "new_string": "const timeout = 2000;",
  "replace_all": false
}
```

## `bash`

Runs a shell command non-interactively.

| Input | Type | Default | Notes |
| --- | --- | --- | --- |
| `command` | string | required | Max 100,000 characters. |
| `cwd` | string | workspace | Must be inside the workspace by default. |
| `timeout_ms` | integer | `permissions.maxBashTimeoutMs` | Capped by the configured maximum. |

Behavior:

- Uses `bash -lc` on POSIX and PowerShell on Windows.
- No TTY; stdin is closed.
- Inherits only the environment allowlist plus explicit env.
- Kills the process group on timeout or abort.
- Captures stdout and stderr separately, each capped at `permissions.maxToolOutputBytes`.
- Reports exit code, duration, timeout, and signal.
- A non-zero exit code is returned as an error result, so the model can react.
- Hard-blocked commands are rejected before execution and produce an actionable error.

Use dedicated tools for reads and edits. `bash` is for builds, tests, version control, and commands
that have no dedicated equivalent.

## Tool registry

The registry is built at startup:

1. Built-in tools.
2. MCP tools, named `mcp__<server>__<tool>`.
3. Plugin tools.
4. `tools.disabled` and `--disable-tool` removals.
5. Profile `tools.allow` (if non-empty) and `tools.deny`.

Every call:

1. Validates input with the tool schema (Zod or JSON Schema).
2. Resolves safe paths and produces a preview/diff when applicable.
3. Requests permission.
4. Executes with an abort signal.
5. Truncates output to `permissions.maxToolOutputBytes`.
6. Emits `tool-start`, `tool-approval`, `tool-approved`/`tool-denied`, and `tool-result` events.

## Disabling tools

Globally:

```yaml
tools:
  disabled: [bash]
```

Per profile:

```yaml
profiles:
  readonly:
    provider: anthropic
    model: claude-sonnet-4-5
    tools:
      deny: [write_file, edit_file, bash]
```

Per run:

```bash
openagent --disable-tool bash --disable-tool mcp__docs__search
```

If no tools remain, the CLI warns and the agent answers without touching the workspace.

## Output limits

`permissions.maxToolOutputBytes` (default 50,000) applies to tool results sent back to the model.
Long output is truncated in the middle so both the beginning and the end survive; shell failures are
usually at the end.

`permissions.maxFileSizeBytes` (default 1,000,000) applies to file reads, writes, and edits.

## Adding tools

Built-ins use `defineTool` in `src/tools/types.ts`. Plugins use the public API in
[plugins.md](plugins.md); MCP servers expose tools automatically.
