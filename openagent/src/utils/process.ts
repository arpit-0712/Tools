import { spawn } from 'node:child_process';
import { toError } from './errors.js';
import { truncateMiddle } from './text.js';

export interface RunProcessOptions {
  command: string;
  args?: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Maximum captured bytes per stream. Additional output is dropped from the middle. */
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /** Optional stdin payload. No TTY is allocated, so interactive prompts fail fast. */
  input?: string;
  /** Use a shell to interpret `command` (mutually exclusive with args). */
  shell?: boolean;
}

export interface RunProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  spawnError: Error | undefined;
}

/**
 * Spawn a child process without a TTY, cap captured output, enforce a timeout,
 * and terminate the whole process group on timeout/abort.
 */
export async function runProcess(options: RunProcessOptions): Promise<RunProcessResult> {
  const startedAt = Date.now();
  const maxOutputBytes = options.maxOutputBytes ?? 256_000;
  const timeoutMs = options.timeoutMs ?? 120_000;

  return await new Promise<RunProcessResult>((resolve) => {
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let spawnError: Error | undefined;

    const isWindows = process.platform === 'win32';
    const child = options.shell
      ? spawn(options.command, {
          cwd: options.cwd,
          env: options.env,
          shell: true,
          detached: !isWindows,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : spawn(options.command, [...(options.args ?? [])], {
          cwd: options.cwd,
          env: options.env,
          detached: !isWindows,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });

    const killTree = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        if (isWindows) {
          child.kill(signal);
        } else {
          // Negative PID targets the detached process group, including grandchildren.
          process.kill(-child.pid, signal);
        }
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Process may already be gone.
        }
      }
    };

    const finish = (exitCode: number | null, exitSignal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      const stdout = truncateMiddle(stdoutBuffer, maxOutputBytes);
      const stderr = truncateMiddle(stderrBuffer, maxOutputBytes);
      resolve({
        stdout: stdout.text,
        stderr: stderr.text,
        exitCode,
        signal: exitSignal,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        stdoutTruncated: stdoutTruncated || stdout.truncated,
        stderrTruncated: stderrTruncated || stderr.truncated,
        spawnError,
      });
    };

    const onAbort = (): void => {
      aborted = true;
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 750).unref();
    };

    if (options.signal) {
      if (options.signal.aborted) {
        aborted = true;
        killTree('SIGKILL');
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 750).unref();
    }, timeoutMs);
    timer.unref();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes <= maxOutputBytes * 2) {
        stdoutBuffer += chunk;
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr.on('data', (chunk: string) => {
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes <= maxOutputBytes * 2) {
        stderrBuffer += chunk;
      } else {
        stderrTruncated = true;
      }
    });

    child.on('error', (error) => {
      spawnError = toError(error);
      finish(null, null);
    });

    child.on('close', (code, exitSignal) => {
      finish(code, exitSignal);
    });

    if (child.stdin) {
      child.stdin.on('error', () => {
        // A command that closes stdin early is not itself an error.
      });
      if (options.input !== undefined) {
        child.stdin.end(options.input);
      } else {
        child.stdin.end();
      }
    }
  });
}

/** Run a command and throw when it exits non-zero. */
export async function requireProcess(options: RunProcessOptions): Promise<RunProcessResult> {
  const result = await runProcess(options);
  if (result.spawnError) {
    throw result.spawnError;
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || 'no output';
    throw new Error(`Command failed (${result.exitCode}): ${options.command} ${options.args?.join(' ') ?? ''}\n${detail}`);
  }
  return result;
}
