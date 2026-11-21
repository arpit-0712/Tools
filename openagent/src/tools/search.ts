import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import fg from 'fast-glob';
import { z } from 'zod';
import { ToolError, toError } from '../utils/errors.js';
import { isPathInside, matchesAnyGlob, relativeDisplayPath, resolveSafePath } from '../utils/paths.js';
import { runProcess } from '../utils/process.js';
import { compileRegExp, isProbablyBinary, pluralize } from '../utils/text.js';
import { defineTool, pathOptions, type ToolContext, type ToolOutcome } from './types.js';

const globSchema = z
  .object({
    pattern: z.string().min(1).describe('Glob pattern, for example "src/**/*.ts" or "**/*.test.*".'),
    path: z.string().default('.').describe('Directory to search from.'),
    ignore: z.array(z.string()).default([]).describe('Additional glob patterns to exclude.'),
    include_hidden: z.boolean().default(false).describe('Include dotfiles and dot-directories.'),
    max_results: z.number().int().min(1).max(2_000).default(200).describe('Maximum number of paths to return.'),
  })
  .strict();

const grepSchema = z
  .object({
    pattern: z.string().min(1).describe('Regular expression to search for (or literal text when fixed_strings is true).'),
    path: z.string().default('.').describe('File or directory to search.'),
    glob: z.string().optional().describe('Optional glob filter, for example "*.ts" or "src/**".'),
    ignore_case: z.boolean().default(false).describe('Case-insensitive search.'),
    fixed_strings: z.boolean().default(false).describe('Treat pattern as literal text instead of a regular expression.'),
    include_hidden: z.boolean().default(false).describe('Include hidden files and directories.'),
    max_results: z.number().int().min(1).max(1_000).default(100).describe('Maximum matches to return.'),
  })
  .strict();

const DEFAULT_IGNORES = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/coverage/**',
  '**/.next/**',
  '**/.turbo/**',
  '**/__pycache__/**',
  '**/.venv/**',
  '**/venv/**',
];

export const globFilesTool = defineTool({
  name: 'glob_files',
  description:
    'Find files by glob pattern. Returns workspace-relative paths sorted alphabetically. '
    + 'Dependency and build directories are excluded by default.',
  category: 'read',
  schema: globSchema,
  summarize: (input) => `${input.pattern} in ${input.path}`,
  execute: async (input, ctx): Promise<ToolOutcome> => {
    const safe = await resolveSafePath(input.path, pathOptions(ctx, false));
    if (!safe.isDirectory) {
      throw new ToolError(`Path is not a directory: ${input.path}`);
    }

    const matches = await fg(input.pattern, {
      cwd: safe.absolutePath,
      dot: input.include_hidden,
      onlyFiles: true,
      unique: true,
      followSymbolicLinks: false,
      suppressErrors: true,
      absolute: false,
      ignore: [...DEFAULT_IGNORES, ...input.ignore],
    });

    const results: string[] = [];
    for (const match of matches.sort((a, b) => a.localeCompare(b))) {
      const absolute = path.resolve(safe.absolutePath, match);
      if (!ctx.config.permissions.allowOutsideWorkspace && !isPathInside(absolute, ctx.workspace)) {
        continue;
      }
      results.push(relativeDisplayPath(absolute, ctx.workspace));
      if (results.length >= input.max_results) break;
    }

    if (results.length === 0) {
      return { content: `No files matched "${input.pattern}" under "${relativeDisplayPath(safe.absolutePath, ctx.workspace)}".` };
    }

    const notes: string[] = [];
    if (matches.length > results.length) {
      notes.push(`Showing ${results.length} of ${matches.length} matches.`);
    }
    const footer = notes.length > 0 ? `\n[${notes.join(' ')}]` : '';
    return {
      content: `${pluralize(results.length, 'file')} matched:\n${results.join('\n')}${footer}`,
      metadata: { count: results.length, total: matches.length },
    };
  },
});

interface GrepMatch {
  file: string;
  line: number;
  text: string;
}

export const grepSearchTool = defineTool({
  name: 'grep_search',
  description:
    'Search file contents with ripgrep when available, falling back to a pure-JS scanner. '
    + 'Returns file:line: text entries.',
  category: 'read',
  schema: grepSchema,
  summarize: (input) => `${input.pattern} in ${input.path}`,
  execute: async (input, ctx): Promise<ToolOutcome> => {
    const safe = await resolveSafePath(input.path, pathOptions(ctx, false));
    const basePath = safe.isDirectory ? safe.absolutePath : path.dirname(safe.absolutePath);
    const target = safe.absolutePath;

    if (!safe.isDirectory) {
      const info = await stat(target);
      if (!info.isFile()) {
        throw new ToolError(`Path is not a regular file: ${input.path}`);
      }
    }

    const hasRipgrep = await detectRipgrep(ctx);
    const found = hasRipgrep
      ? await ripgrepSearch(input, basePath, target, ctx)
      : await fallbackSearch(input, basePath, target, safe.isDirectory, ctx);
    const matches = found.filter((match) => !isSensitiveFile(match.file, ctx));
    const suppressed = found.length - matches.length;
    const displayPath = relativeDisplayPath(safe.absolutePath, ctx.workspace);

    if (matches.length === 0) {
      const note = suppressed > 0
        ? ` ${suppressed} sensitive file match(es) hidden by permissions.blockSensitiveReads.`
        : '';
      return {
        content: `No matches for "${input.pattern}" in "${displayPath}".${note}`,
        metadata: { count: 0, suppressed },
      };
    }

    const sorted = matches.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
    const limited = sorted.slice(0, input.max_results);
    const rendered = limited
      .map((match) => `${match.file}:${match.line}: ${match.text}`)
      .join('\n');
    const notes: string[] = [];
    if (sorted.length > limited.length) {
      notes.push(`Showing ${limited.length} of ${sorted.length} matches. Increase max_results or narrow the search.`);
    }
    if (suppressed > 0) {
      notes.push(`${suppressed} sensitive file match(es) hidden by permissions.blockSensitiveReads.`);
    }
    const footer = notes.length > 0 ? `\n[${notes.join(' ')}]` : '';

    return {
      content: `${pluralize(sorted.length, 'match', 'matches')}:\n${rendered}${footer}`,
      metadata: { count: sorted.length, shown: limited.length, suppressed },
    };
  },
});

/**
 * Sensitive-path protection must apply to content searches too, otherwise
 * `grep_search` becomes a way to read secrets that `read_file` refuses.
 */
function isSensitiveFile(file: string, ctx: ToolContext): boolean {
  if (!ctx.config.permissions.blockSensitiveReads) return false;
  const absolute = path.isAbsolute(file) ? file : path.resolve(ctx.workspace, file);
  const relative = path.relative(ctx.workspace, absolute).split(path.sep).join('/');
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  return matchesAnyGlob(relative, ctx.config.permissions.sensitivePaths);
}

function detectRipgrep(ctx: ToolContext): Promise<boolean> {
  return runProcess({
    command: 'rg',
    args: ['--version'],
    cwd: ctx.workspace,
    timeoutMs: 3_000,
    maxOutputBytes: 4_000,
    env: buildSearchEnv(ctx),
  }).then((result) => result.spawnError === undefined && result.exitCode === 0);
}

function buildSearchEnv(ctx: ToolContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...ctx.config.permissions.env };
  const allowlist = ctx.config.permissions.envAllowlist;
  for (const key of allowlist) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function ripgrepSearch(
  input: z.infer<typeof grepSchema>,
  basePath: string,
  target: string,
  ctx: ToolContext,
): Promise<GrepMatch[]> {
  const args = ['--json', '--line-number', '--color', 'never', '--no-messages'];
  if (input.ignore_case) args.push('--ignore-case');
  if (input.fixed_strings) args.push('--fixed-strings');
  if (input.include_hidden) args.push('--hidden');
  if (input.glob !== undefined) args.push('--glob', input.glob);
  for (const ignore of DEFAULT_IGNORES) args.push('--glob', `!${ignore}`);
  args.push('--max-filesize', `${ctx.config.permissions.maxFileSizeBytes}`);
  args.push('--', input.pattern);
  args.push(target);

  const result = await runProcess({
    command: 'rg',
    args,
    cwd: basePath,
    timeoutMs: 60_000,
    maxOutputBytes: 8_000_000,
    env: buildSearchEnv(ctx),
    signal: ctx.signal,
  });

  if (result.spawnError !== undefined) {
    throw new ToolError(`ripgrep failed to start: ${result.spawnError.message}`);
  }
  // Exit code 1 means "no matches"; 2 means a real error.
  if (result.exitCode === 2) {
    const detail = result.stderr.trim() || 'invalid pattern or unreadable path';
    throw new ToolError(`grep_search failed: ${detail}`);
  }
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new ToolError(`grep_search exited with code ${String(result.exitCode)}.`);
  }

  const matches: GrepMatch[] = [];
  for (const line of result.stdout.split('\n')) {
    if (line.trim() === '') continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event) || event.type !== 'match') continue;
    const data = event.data;
    if (!isRecord(data)) continue;
    const pathText = extractRgText(data.path);
    const lineNumber = typeof data.line_number === 'number' ? data.line_number : 0;
    const lineText = extractRgText(data.lines)?.replace(/\r?\n$/, '') ?? '';
    if (pathText === undefined) continue;
    const absolute = path.isAbsolute(pathText) ? pathText : path.resolve(basePath, pathText);
    if (!ctx.config.permissions.allowOutsideWorkspace && !isPathInside(absolute, ctx.workspace)) {
      continue;
    }
    matches.push({
      file: relativeDisplayPath(absolute, ctx.workspace),
      line: lineNumber,
      text: lineText,
    });
    if (matches.length >= input.max_results * 5) break;
  }
  return matches;
}

function extractRgText(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.bytes === 'string') {
    try {
      return Buffer.from(value.bytes, 'base64').toString('utf8');
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function fallbackSearch(
  input: z.infer<typeof grepSchema>,
  basePath: string,
  target: string,
  isDirectory: boolean,
  ctx: ToolContext,
): Promise<GrepMatch[]> {
  const flags = input.ignore_case ? 'i' : '';
  const expression = input.fixed_strings
    ? compileRegExp(input.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)
    : compileRegExp(input.pattern, flags);

  const files: string[] = [];
  if (isDirectory) {
    const patterns = input.glob ?? '**/*';
    const found = await fg(patterns, {
      cwd: basePath,
      dot: input.include_hidden,
      onlyFiles: true,
      followSymbolicLinks: false,
      suppressErrors: true,
      absolute: false,
      ignore: DEFAULT_IGNORES,
    });
    for (const entry of found.sort((a, b) => a.localeCompare(b))) {
      const absolute = path.resolve(basePath, entry);
      if (!ctx.config.permissions.allowOutsideWorkspace && !isPathInside(absolute, ctx.workspace)) continue;
      files.push(absolute);
    }
  } else {
    files.push(target);
  }

  const matches: GrepMatch[] = [];
  const maxBytes = ctx.config.permissions.maxFileSizeBytes;
  for (const file of files) {
    if (matches.length >= input.max_results * 5) break;
    if (ctx.signal.aborted) break;

    let info;
    try {
      info = await stat(file);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > maxBytes) continue;

    let buffer: Buffer;
    try {
      buffer = await readFile(file);
    } catch {
      continue;
    }
    if (isProbablyBinary(buffer)) continue;
    const text = buffer.toString('utf8');
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      expression.lastIndex = 0;
      if (expression.test(line)) {
        matches.push({
          file: relativeDisplayPath(file, ctx.workspace),
          line: index + 1,
          text: line.length > 500 ? `${line.slice(0, 497)}…` : line,
        });
        if (matches.length >= input.max_results * 5) break;
      }
    }
  }
  return matches;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const searchTools = [globFilesTool, grepSearchTool] as const;

/** Exposed for diagnostics: is ripgrep usable in this environment? */
export async function isRipgrepAvailable(cwd: string): Promise<boolean> {
  const result = await runProcess({ command: 'rg', args: ['--version'], cwd, timeoutMs: 3_000 });
  return result.spawnError === undefined && result.exitCode === 0;
}

/** Convert a low-level failure into a readable search error. */
export function describeSearchError(error: unknown): string {
  return toError(error).message;
}
