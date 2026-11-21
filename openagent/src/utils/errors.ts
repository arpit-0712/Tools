/**
 * Error hierarchy used across the CLI.
 *
 * Every error carries a stable machine-readable `code`, an optional actionable
 * `hint`, and the process exit code that the CLI should use when the error is
 * fatal. Keeping this centralized makes both headless output and the TUI
 * consistent.
 */

export type ErrorCode =
  | 'CONFIG_ERROR'
  | 'PROVIDER_ERROR'
  | 'MISSING_API_KEY'
  | 'TOOL_ERROR'
  | 'PERMISSION_DENIED'
  | 'SESSION_ERROR'
  | 'MCP_ERROR'
  | 'PLUGIN_ERROR'
  | 'ABORTED'
  | 'USAGE_ERROR'
  | 'INTERNAL_ERROR';

export interface OpenAgentErrorOptions {
  code: ErrorCode;
  exitCode?: number;
  hint?: string;
  cause?: unknown;
}

export class OpenAgentError extends Error {
  readonly code: ErrorCode;
  readonly exitCode: number;
  readonly hint: string | undefined;

  constructor(message: string, options: OpenAgentErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'OpenAgentError';
    this.code = options.code;
    this.exitCode = options.exitCode ?? 1;
    this.hint = options.hint;
  }
}

export class ConfigError extends OpenAgentError {
  constructor(message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, { code: 'CONFIG_ERROR', exitCode: 2, ...options });
    this.name = 'ConfigError';
  }
}

export class ProviderError extends OpenAgentError {
  constructor(message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, { code: 'PROVIDER_ERROR', ...options });
    this.name = 'ProviderError';
  }
}

export class MissingApiKeyError extends OpenAgentError {
  constructor(message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, { code: 'MISSING_API_KEY', exitCode: 2, ...options });
    this.name = 'MissingApiKeyError';
  }
}

export class ToolError extends OpenAgentError {
  constructor(message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, { code: 'TOOL_ERROR', ...options });
    this.name = 'ToolError';
  }
}

export class PermissionDeniedError extends OpenAgentError {
  constructor(message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, { code: 'PERMISSION_DENIED', exitCode: 3, ...options });
    this.name = 'PermissionDeniedError';
  }
}

export class SessionError extends OpenAgentError {
  constructor(message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, { code: 'SESSION_ERROR', exitCode: 2, ...options });
    this.name = 'SessionError';
  }
}

export class McpError extends OpenAgentError {
  constructor(message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, { code: 'MCP_ERROR', ...options });
    this.name = 'McpError';
  }
}

export class PluginError extends OpenAgentError {
  constructor(message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, { code: 'PLUGIN_ERROR', ...options });
    this.name = 'PluginError';
  }
}

export class AbortedError extends OpenAgentError {
  constructor(message = 'Operation aborted.', options: { cause?: unknown } = {}) {
    super(message, { code: 'ABORTED', exitCode: 130, ...options });
    this.name = 'AbortedError';
  }
}

export class UsageError extends OpenAgentError {
  constructor(message: string, options: { hint?: string; cause?: unknown } = {}) {
    super(message, { code: 'USAGE_ERROR', exitCode: 2, ...options });
    this.name = 'UsageError';
  }
}

/** Coerce an unknown thrown value into an Error without losing non-Error payloads. */
export function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (typeof value === 'string') return new Error(value);
  try {
    return new Error(JSON.stringify(value));
  } catch {
    return new Error(String(value));
  }
}

/** True when an error represents a user or signal-initiated abort. */
export function isAbortError(value: unknown): boolean {
  if (value instanceof OpenAgentError && value.code === 'ABORTED') return true;
  const error = toError(value);
  return (
    error.name === 'AbortError' ||
    error.name === 'TimeoutError' ||
    /aborted|abort signal/i.test(error.message)
  );
}

/** Format an error for humans, including the actionable hint when present. */
export function formatError(value: unknown, includeStack = false): string {
  const error = toError(value);
  if (error instanceof OpenAgentError) {
    const lines = [`${error.name}: ${error.message}`];
    if (error.hint) lines.push(`Hint: ${error.hint}`);
    if (includeStack && error.stack) lines.push(error.stack);
    return lines.join('\n');
  }
  if (includeStack && error.stack) return error.stack;
  return `${error.name}: ${error.message}`;
}

/** Wrap non-OpenAgent errors so callers can always rely on a code and exit code. */
export function normalizeError(value: unknown, fallbackCode: ErrorCode = 'INTERNAL_ERROR'): OpenAgentError {
  if (value instanceof OpenAgentError) return value;
  const error = toError(value);
  return new OpenAgentError(error.message, { code: fallbackCode, cause: error });
}

/**
 * Translate provider/network failures into actionable messages. The AI SDK
 * surfaces HTTP status text in its errors, so we classify the common cases
 * without depending on provider-specific error classes.
 */
export function describeProviderFailure(value: unknown): string {
  const error = toError(value);
  const message = error.message;
  const status = 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : undefined;

  if (status === 401 || /unauthori[sz]ed|invalid api key|authentication/i.test(message)) {
    return 'The provider rejected the credentials. Check the provider apiKey/apiKeyEnv configuration.';
  }
  if (status === 403 || /forbidden|permission denied/i.test(message)) {
    return 'The provider refused the request (403). Verify the API key scopes and model access.';
  }
  if (status === 404 || /model.*not found|no such model/i.test(message)) {
    return 'The provider could not find the requested model. Run `openagent models` and verify the model id.';
  }
  if (status === 429 || /rate limit|too many requests/i.test(message)) {
    return 'The provider rate-limited the request. Wait a moment, switch profiles, or lower maxSteps.';
  }
  if (/context length|maximum context|token limit|too many tokens/i.test(message)) {
    return 'The conversation exceeded the model context window. Enable compaction or start a new session.';
  }
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|network/i.test(message)) {
    return 'Could not reach the model endpoint. Check baseURL and make sure the local server (Ollama, vLLM, LM Studio) is running.';
  }
  return message;
}
