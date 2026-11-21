/** Text helpers shared by tools, the agent loop, and the TUI. */

const ANSI_PATTERN = /\u001B\[[0-?]*[ -/]*[@-~]/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, '');
}

export function byteLength(input: string): number {
  return Buffer.byteLength(input, 'utf8');
}

export interface TruncatedText {
  text: string;
  truncated: boolean;
  originalBytes: number;
  keptBytes: number;
}

/**
 * Truncate text to a byte budget while keeping both the beginning and the end.
 * Keeping the tail matters for shell output, where the failure is usually last.
 */
export function truncateMiddle(input: string, maxBytes: number, marker = '\n... [output truncated] ...\n'): TruncatedText {
  const originalBytes = byteLength(input);
  if (originalBytes <= maxBytes) {
    return { text: input, truncated: false, originalBytes, keptBytes: originalBytes };
  }

  const markerBytes = byteLength(marker);
  const budget = Math.max(0, maxBytes - markerBytes);
  const headBudget = Math.floor(budget * 0.65);
  const tailBudget = budget - headBudget;

  const head = sliceByBytes(input, headBudget, 'start');
  const tail = sliceByBytes(input, tailBudget, 'end');
  const text = `${head}${marker}${tail}`;

  return {
    text,
    truncated: true,
    originalBytes,
    keptBytes: byteLength(text),
  };
}

export function truncateEnd(input: string, maxBytes: number, suffix = '... [truncated]'): string {
  if (byteLength(input) <= maxBytes) return input;
  const suffixBytes = byteLength(suffix);
  const budget = Math.max(0, maxBytes - suffixBytes);
  return `${sliceByBytes(input, budget, 'start')}${suffix}`;
}

function sliceByBytes(input: string, maxBytes: number, side: 'start' | 'end'): string {
  if (maxBytes <= 0) return '';
  let result: string;
  if (side === 'start') {
    result = Buffer.from(input, 'utf8').subarray(0, maxBytes).toString('utf8');
  } else {
    const buffer = Buffer.from(input, 'utf8');
    result = buffer.subarray(Math.max(0, buffer.length - maxBytes)).toString('utf8');
  }
  // Buffer slicing can cut a multi-byte character; strip the replacement chars
  // introduced at the cut boundary.
  return result.replace(/^\uFFFD+/, '').replace(/\uFFFD+$/, '');
}

/**
 * Fast heuristic token estimate. Real tokenizers are provider-specific, so we
 * deliberately over-estimate: code is denser than prose and non-Latin scripts
 * produce fewer characters per token.
 */
export function estimateTokens(input: string): number {
  if (!input) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const char of input) {
    if (char.charCodeAt(0) < 128) ascii += 1;
    else nonAscii += 1;
  }
  // ~4 ASCII chars/token for prose, code closer to 3.5. Non-ASCII is often
  // 1-2 tokens per character.
  const asciiTokens = ascii / 3.6;
  const nonAsciiTokens = nonAscii / 1.5;
  return Math.ceil(asciiTokens + nonAsciiTokens);
}

export function estimateMessageTokens(value: unknown): number {
  return estimateTokens(JSON.stringify(value) ?? '') + 4;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat('en-US').format(Math.round(value));
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

/** One-line preview suitable for tool cards and logs. */
export function oneLine(input: string, maxLength = 120): string {
  const flattened = input.replace(/\s+/g, ' ').trim();
  if (flattened.length <= maxLength) return flattened;
  return `${flattened.slice(0, Math.max(0, maxLength - 1))}…`;
}

/** Redact common credential shapes before writing diagnostics to disk or stderr. */
export function redactSecrets(input: string): string {
  return input
    .replace(/\b(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]{8,}\b/g, '$1…[redacted]')
    .replace(/\b(ghp_[A-Za-z0-9]{8})[A-Za-z0-9]{8,}\b/g, '$1…[redacted]')
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{6})[A-Za-z0-9-]{6,}\b/g, '$1…[redacted]')
    .replace(/(Authorization:\s*(?:Bearer|Basic)\s+)[^\s]+/gi, '$1[redacted]')
    .replace(/(api[_-]?key["'\s:=]+)[A-Za-z0-9._-]{12,}/gi, '$1[redacted]');
}

export function isProbablyBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  for (const byte of sample) {
    if (byte === 0) return true;
  }
  return false;
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Return the first N lines and indicate how many were omitted. */
export function clampLines(input: string, maxLines: number): { text: string; omitted: number } {
  const lines = input.split('\n');
  if (lines.length <= maxLines) return { text: input, omitted: 0 };
  const kept = lines.slice(0, maxLines).join('\n');
  return { text: kept, omitted: lines.length - maxLines };
}

export function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Safely compile a user-supplied regex, returning a readable error. */
export function compileRegExp(pattern: string, flags = ''): RegExp {
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid regular expression "${pattern}": ${reason}`);
  }
}
