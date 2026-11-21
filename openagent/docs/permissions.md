# Permissions and safety

openagent is designed to be useful without being reckless. Reads are cheap and reversible; writes,
shell commands, and network calls are not. The permission system makes that distinction explicit.

## Decision order

Every tool call goes through `PermissionManager.check`. Rules are evaluated in this order:

1. **Hard blocklist.** `permissions.blockedBashPatterns` deny the command. This applies in **every**
   mode, including `bypass`, and cannot be overridden by `--auto-approve`.
2. **Plan mode.** Any non-read tool is denied. No prompt is shown.
3. **Bypass.** If the mode is `bypass`, allow.
4. **acceptEdits.** Write-category tools are allowed.
5. **Tool opt-in.** MCP servers and plugins configured with `autoApprove` are allowed.
6. **CLI opt-in.** Tools passed with `--auto-approve` are allowed. This is an explicit per-run
   action and overrides `requireApproval`.
7. **Session allowlist.** A tool approved earlier with `[a]` is allowed for the rest of the process.
8. **Bash pattern opt-in.** Commands matching `permissions.autoApproveBashPatterns` are allowed.
9. **Forced prompt.** Tools in `permissions.requireApproval`, and every `execute`-category tool,
   prompt. If there is no interactive approver, the call is denied.
10. **Config auto-approve.** Tools in `permissions.autoApprove` are allowed.
11. **Category fallback.** Read tools are allowed. Write, network, and other tools prompt (and are
    denied when no approver exists).

A denial is returned to the model as a failed tool result with the reason. The model is instructed
not to bypass a denial with a different tool.

## Modes

### `default`

The normal interactive mode. Reads run freely; writes and commands ask.

### `acceptEdits`

Auto-approves file writes and edits. Shell commands, network tools, and MCP/plugin calls still prompt
unless separately trusted.

```bash
openagent --permission-mode acceptEdits
```

This is also the recommended headless mode for refactors that only touch files.

### `plan`

Read-only investigation. The agent can read, list, glob, grep, and reason, but every mutating tool is
denied before any prompt. The system prompt also tells the model it is in plan mode.

```bash
openagent --permission-mode plan -p "produce an implementation plan for the parser rewrite"
```

A profile can pin plan mode:

```yaml
profiles:
  plan:
    provider: anthropic
    model: claude-sonnet-4-5
    permissionMode: plan
```

### `bypass`

Approves everything except the hard blocklist. Use it only in a trusted workspace or container.

```bash
openagent --permission-mode bypass
```

## Headless behavior

Headless runs have no approval UI. Any tool that would prompt is **denied**. This is intentional: a
script should not silently modify files or run commands because nobody was there to answer.

Enable behavior explicitly:

```bash
openagent -p "apply the refactor" --permission-mode acceptEdits
openagent -p "run the test suite" --auto-approve bash
openagent -p "run the full migration" --permission-mode bypass
```

`--auto-approve` is repeatable and accepts comma-separated names:

```bash
openagent -p "format and test" --auto-approve bash,write_file
```

The hard blocklist still applies. `--auto-approve bash` does not permit `sudo rm -rf /`.

## Interactive approvals

The TUI shows the tool name, category, risk, a summary, and a diff or command preview.

```text
[y] Approve   [n] Deny   [a] Always allow this tool in this session
```

- `y` approves this call.
- `n` denies this call.
- `a` approves this call and every later call to the same tool name in this process.
- Arrow keys / `Tab` move the selection; `Enter` confirms.
- `Esc` denies.

The session allowlist is in memory only. It is not persisted to disk and resets on exit.

## Command blocklist

Default `blockedBashPatterns` reject:

- recursive deletion of `/`, `~`, `$HOME`, or `*`
- fork bombs
- `mkfs` and raw writes to block devices
- host power commands (`shutdown`, `reboot`, `poweroff`, `halt`)
- recursive `chmod 777 /` and `chown -R … /`
- `sudo`
- `curl … | sh` / `wget … | sh`-style remote execution

Patterns are regular expressions validated at config load. They are tested against both the raw
command and a whitespace-normalized version. Remove or change them deliberately in config:

```yaml
permissions:
  blockedBashPatterns:
    - '\brm\s+-rf\s+/(\s|$)'
```

An empty list disables the hard blocklist. Do that only in a disposable environment.

## Auto-approving commands by pattern

```yaml
permissions:
  autoApproveBashPatterns:
    - '^git (status|diff|log|show|branch)\b'
    - '^npm (test|run typecheck|run build)\b'
    - '^ls\b'
```

Keep patterns anchored and narrow. They only apply to the `bash` tool, and the hard blocklist is
checked first. A pattern like `.*` effectively disables approval for shell commands.

## Filesystem boundaries

- All paths are resolved through `resolveSafePath`.
- By default, reads and writes must stay inside the workspace. Set
  `permissions.allowOutsideWorkspace: true` to opt out.
- `permissions.protectedPaths` (default `.git/**`, `.openagent/**`) can never be written.
- Symlinks are resolved; a symlink pointing outside the workspace does not grant access.
- `permissions.sensitivePaths` marks secrets. Set `blockSensitiveReads: true` to deny reading them.
- `permissions.maxFileSizeBytes` caps read, write, and edit size.

## Shell sandbox

The `bash` tool:

- Runs without a TTY and with stdin closed, so interactive prompts fail instead of hanging.
- Inherits only `permissions.envAllowlist`, plus explicit `permissions.env`.
- Uses a timeout (`permissions.maxBashTimeoutMs`, overridable per call up to that cap).
- Kills the whole process group on timeout or abort.
- Caps captured stdout/stderr at `permissions.maxToolOutputBytes`, keeping the head and tail.
- Rejects NUL bytes and any command matching the hard blocklist.

## MCP and plugin tools

MCP tools are named `mcp__<server>__<tool>` and plugin tools use their declared names. Both use the
same permission flow.

- `mcpServers.<name>.autoApprove: true` trusts that server's tools.
- A plugin tool can set `autoApprove: true`.
- Trusted tools are still subject to the hard bash blocklist if they invoke `bash` themselves, and
  are still disabled by `tools.deny` / `--disable-tool`.

## Recommended profiles

Read-only investigation:

```yaml
profiles:
  investigate:
    provider: anthropic
    model: claude-sonnet-4-5
    permissionMode: plan
    tools:
      deny: [write_file, edit_file, bash]
```

File-only refactoring in CI:

```bash
openagent -p "apply the migration" --permission-mode acceptEdits
```

Full autonomy in a container:

```bash
openagent --permission-mode bypass --disable-mcp
```

## Auditing

- Interactive runs log to `~/.openagent/logs/openagent.log` by default.
- `--stream-json` emits `tool-approval`, `tool-approved`, `tool-denied`, and `tool-result` records.
- Sessions record every message, including tool calls and results, in JSONL.
- `openagent config show` redacts keys before printing the merged config.
