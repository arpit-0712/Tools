import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ToolError } from '../utils/errors.js';
import { relativeDisplayPath, resolveSafePath } from '../utils/paths.js';
import { runProcess } from '../utils/process.js';
import { normalizeShellCommand } from '../utils/shell.js';
import { compileRegExp, formatBytes, formatDuration, truncateMiddle } from '../utils/text.js';
import { defineTool, pathOptions, type ToolContext, type ToolOutcome } from './types.js';

const bashSchema = z
  .object({
    command: z.string().min(1).max(100_000).describe('Shell command to run. Runs non-interactively with stdin closed.'),
    cwd: z.string().optional().describe('Working directory, relative to the workspace. Defaults to the workspace root.'),
    timeout_ms: z.number().int().min(100).max(3_600_000).optional().describe('Timeout override in milliseconds.'),
  })
  .strict();

export const bashTool = defineTool({
  name: 'bash',
  description:
    'Run a shell command non-interactively. The environment is filtered, output is capped, and the process group is '
    + 'killed on timeout. Requires approval. Do not use this for file reads/edits that dedicated tools handle safely.',
  category: 'execute',
  schema: bashSchema,
  summarize: (input) => input.command.replace(/\s+/g, ' ').trim().slice(0, 140),
  preview: async (input, ctx) => {
    const directory = input.cwd ?? '.';
    const safe = await resolveSafePath(directory, pathOptions(ctx, false));
    if (!safe.isDirectory) {
      throw new ToolError(`cwd is not a directory: ${directory}`);
    }
    return {
      summary: `$ ${input.command}`,
      details: `cwd: ${relativeDisplayPath(safe.absolutePath, ctx.workspace)}\ntimeout: ${input.timeout_ms ?? ctx.config.permissions.maxBashTimeoutMs}ms`,
      risk: 'high',
    };
  },
  execute: async (input, ctx): Promise<ToolOutcome> => {
    assertCommandSafe(input.command, ctx);

    const directory = input.cwd ?? '.';
    const safe = await resolveSafePath(directory, pathOptions(ctx, false));
    if (!safe.isDirectory) {
      throw new ToolError(`cwd is not a directory: ${directory}`);
    }

    const configuredTimeout = input.timeout_ms ?? ctx.config.permissions.maxBashTimeoutMs;
    const timeoutMs = Math.min(configuredTimeout, ctx.config.permissions.maxBashTimeoutMs);
    const maxOutput = ctx.config.permissions.maxToolOutputBytes;
    const shell = resolveShell();
    const env = buildSandboxEnv(ctx);

    const result = await runProcess({
      command: shell.command,
      args: [...shell.args, input.command],
      cwd: safe.absolutePath,
      env,
      timeoutMs,
      maxOutputBytes: maxOutput,
      signal: ctx.signal,
    });

    if (result.spawnError !== undefined) {
      throw new ToolError(`Failed to start shell (${shell.command}): ${result.spawnError.message}`);
    }

    const sections: string[] = [
      `$ ${input.command}`,
      `cwd: ${relativeDisplayPath(safe.absolutePath, ctx.workspace)} · exit ${result.exitCode ?? 'killed'} · ${formatDuration(result.durationMs)}`,
    ];
    if (result.stdout.trim() !== '') sections.push(`--- stdout ---\n${result.stdout.trimEnd()}`);
    if (result.stderr.trim() !== '') sections.push(`--- stderr ---\n${result.stderr.trimEnd()}`);
    if (result.timedOut) sections.push(`[Command timed out after ${formatDuration(timeoutMs)}; process group killed.]`);
    if (result.aborted) sections.push('[Command aborted by user.]');
    if (result.signal !== null) sections.push(`[Terminated by signal ${result.signal}.]`);
    if (result.stdoutTruncated || result.stderrTruncated) {
      sections.push(`[Output exceeded ${formatBytes(maxOutput)} and was truncated.]`);
    }
    if (result.stdout === '' && result.stderr === '' && !result.timedOut && !result.aborted) {
      sections.push('[No output.]');
    }

    const combined = truncateMiddle(sections.join('\n\n'), maxOutput).text;
    const failed = result.exitCode === null || result.exitCode !== 0 || result.timedOut || result.aborted;
    return {
      content: combined,
      isError: failed,
      metadata: {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        aborted: result.aborted,
        durationMs: result.durationMs,
      },
    };
  },
});

function assertCommandSafe(command: string, ctx: ToolContext): void {
  if (command.includes('\u0000')) {
    throw new ToolError('Command contains a NUL byte.');
  }
  const normalized = normalizeShellCommand(command);
  for (const pattern of ctx.config.permissions.blockedBashPatterns) {
    const expression = compileRegExp(pattern);
    if (expression.test(command) || expression.test(normalized)) {
      throw new ToolError(
        `Command blocked by permissions.blockedBashPatterns (matched /${expression.source}/).`,
        { hint: 'Run a narrower command, or update the blocklist deliberately in your config.' },
      );
    }
  }
}

export interface ShellInvocation {
  command: string;
  args: string[];
}

export function resolveShell(platform = process.platform, env: NodeJS.ProcessEnv = process.env): ShellInvocation {
  if (platform === 'win32') {
    return { command: env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c'] };
  }
  const candidate = env.SHELL;
  if (candidate !== undefined && path.isAbsolute(candidate) && /(?:sh|bash|zsh|fish|ksh)$/.test(candidate)) {
    // `-c` (not `-lc`) avoids loading interactive startup files and their prompts.
    return { command: candidate, args: ['-c'] };
  }
  return { command: '/bin/sh', args: ['-c'] };
}

/**
 * Build a minimal environment: only allowlisted variables plus explicit config
 * overrides. Credentials in the parent process (API keys, cloud tokens) do not
 * leak into model-generated commands.
 */
export function buildSandboxEnv(
  ctx: Pick<ToolContext, 'config'>,
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ctx.config.permissions.envAllowlist) {
    const value = parentEnv[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(ctx.config.permissions.env)) {
    env[key] = value;
  }

  env.TERM = env.TERM ?? 'dumb';
  env.NO_COLOR = env.NO_COLOR ?? '1';
  env.FORCE_COLOR = env.FORCE_COLOR ?? '0';
  env.GIT_TERMINAL_PROMPT = env.GIT_TERMINAL_PROMPT ?? '0';
  env.GIT_PAGER = env.GIT_PAGER ?? 'cat';
  env.PAGER = env.PAGER ?? 'cat';
  env.GH_PROMPT_DISABLED = env.GH_PROMPT_DISABLED ?? '1';
  env.PIP_NO_INPUT = env.PIP_NO_INPUT ?? '1';
  return env;
}

export const bashTools = [bashTool] as const;

/** Read-only helper used by prompts to describe the shell without executing it. */
export async function describeShell(cwd: string): Promise<string> {
  const shell = resolveShell();
  try {
    const info = await stat(cwd);
    if (!info.isDirectory()) return `${shell.command} (workspace unavailable)`;
  } catch {
    return `${shell.command} (workspace unavailable)`;
  }
  return `${shell.command} in ${cwd}`;
}
