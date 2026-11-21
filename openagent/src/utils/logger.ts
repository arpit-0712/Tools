import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './text.js';

export type LogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

export interface LoggerOptions {
  level: LogLevel;
  /** When set, logs are appended to this file instead of stderr (keeps the TUI clean). */
  file?: string;
  /** Prefix for every line, useful for child loggers. */
  scope?: string;
}

/**
 * Small dependency-free logger. It intentionally never writes to stdout: stdout
 * is reserved for agent answers in headless mode.
 */
export class Logger {
  private readonly level: LogLevel;
  private readonly file: string | undefined;
  private readonly scope: string | undefined;
  private fileReady = false;

  constructor(options: LoggerOptions) {
    this.level = options.level;
    this.file = options.file;
    this.scope = options.scope;
  }

  child(scope: string): Logger {
    return new Logger({
      level: this.level,
      file: this.file,
      scope: this.scope ? `${this.scope}:${scope}` : scope,
    });
  }

  isLevelEnabled(level: Exclude<LogLevel, 'silent'>): boolean {
    return LEVEL_WEIGHT[this.level] >= LEVEL_WEIGHT[level];
  }

  error(message: string, details?: unknown): void {
    this.write('error', message, details);
  }

  warn(message: string, details?: unknown): void {
    this.write('warn', message, details);
  }

  info(message: string, details?: unknown): void {
    this.write('info', message, details);
  }

  debug(message: string, details?: unknown): void {
    this.write('debug', message, details);
  }

  private write(level: Exclude<LogLevel, 'silent'>, message: string, details?: unknown): void {
    if (!this.isLevelEnabled(level)) return;

    let suffix = '';
    if (details !== undefined) {
      if (details instanceof Error) {
        suffix = ` ${details.name}: ${details.message}`;
      } else {
        try {
          suffix = ` ${JSON.stringify(details)}`;
        } catch {
          suffix = ` ${String(details)}`;
        }
      }
    }

    const timestamp = new Date().toISOString();
    const scope = this.scope ? ` [${this.scope}]` : '';
    const line = redactSecrets(`${timestamp} ${level.toUpperCase()}${scope} ${message}${suffix}`);

    if (this.file) {
      try {
        if (!this.fileReady) {
          mkdirSync(path.dirname(this.file), { recursive: true });
          this.fileReady = true;
        }
        appendFileSync(this.file, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch {
        // Logging must never take down the CLI.
      }
      return;
    }

    process.stderr.write(`${line}\n`);
  }
}

export function createLogger(level: LogLevel, file?: string): Logger {
  return new Logger(file === undefined ? { level } : { level, file });
}

export function isLogLevel(value: string): value is LogLevel {
  return value === 'silent' || value === 'error' || value === 'warn' || value === 'info' || value === 'debug';
}
