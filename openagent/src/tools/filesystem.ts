import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { z } from 'zod';
import { ToolError, toError } from '../utils/errors.js';
import { relativeDisplayPath, resolveSafePath } from '../utils/paths.js';
import { byteLength, formatBytes, isProbablyBinary, pluralize, truncateMiddle } from '../utils/text.js';
import { defineTool, pathOptions, type ToolContext, type ToolOutcome } from './types.js';
import { runProcess, buildSandboxEnv } from '../utils/process.js';

const DEFAULT_MAX_FILE_BYTES = 1_000_000;

const readFileSchema = z
  .object({
    path: z.string().min(1).describe('Workspace-relative or absolute path to the file.'),
    offset: z.number().int().min(1).optional().describe('First line to return (1-based).'),
    limit: z.number().int().min(1).max(5_000).optional().describe('Maximum number of lines to return.'),
  })
  .strict();

const writeFileSchema = z
  .object({
    path: z.string().min(1).describe('Path to write. Parent directories are created when needed.'),
    content: z.string().describe('Full file content. Overwrites the existing file.'),
    create_dirs: z.boolean().default(true).describe('Create missing parent directories.'),
  })
  .strict();

const editFileSchema = z
  .object({
    path: z.string().min(1).describe('Path to edit.'),
    old_string: z
      .string()
      .min(1)
      .describe('Exact text to replace, including indentation. Must uniquely match unless replace_all is true.'),
    new_string: z.string().describe('Replacement text. Use an empty string to delete the match.'),
    replace_all: z.boolean().default(false).describe('Replace every exact occurrence instead of requiring a unique match.'),
  })
  .strict();

const listDirSchema = z
  .object({
    path: z.string().default('.').describe('Directory to list, relative to the workspace.'),
    depth: z.number().int().min(1).max(6).default(2).describe('Recursion depth.'),
    include_hidden: z.boolean().default(false).describe('Include dotfiles and dot-directories.'),
    max_entries: z.number().int().min(1).max(5_000).default(500).describe('Safety limit on rendered entries.'),
  })
  .strict();

export interface EditResult {
  newContent: string;
  replacements: number;
  matchLines: number[];
}

const IGNORED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'vendor',
  '.idea',
  '.vscode',
]);

/**
 * Pure search/replace engine used by edit_file and its unit tests.
 * Rejects ambiguous matches rather than guessing, and refuses no-op edits.
 */
export function applySearchReplace(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): EditResult {
  if (oldString === '') {
    throw new ToolError('old_string must not be empty.');
  }
  if (oldString === newString) {
    throw new ToolError('old_string and new_string are identical; no edit would be made.');
  }

  const matchLines: number[] = [];
  let searchFrom = 0;
  for (;;) {
    const index = content.indexOf(oldString, searchFrom);
    if (index === -1) break;
    matchLines.push(countLinesBefore(content, index));
    searchFrom = index + oldString.length;
    if (searchFrom >= content.length) break;
  }

  if (matchLines.length === 0) {
    throw new ToolError(
      'old_string was not found in the file. The match is exact, including whitespace and indentation.',
      { hint: 'Re-read the file and copy the exact text, or use write_file for a full rewrite.' },
    );
  }

  if (matchLines.length > 1 && !replaceAll) {
    const locations = matchLines.map((line) => `line ${line}`).join(', ');
    throw new ToolError(
      `old_string matched ${matchLines.length} times (${locations}). Add surrounding context to make it unique, or set replace_all to true.`,
    );
  }

  let newContent: string;
  let replacements: number;
  if (replaceAll) {
    const pieces = content.split(oldString);
    replacements = pieces.length - 1;
    newContent = pieces.join(newString);
  } else {
    const index = content.indexOf(oldString);
    newContent = `${content.slice(0, index)}${newString}${content.slice(index + oldString.length)}`;
    replacements = 1;
  }

  return { newContent, replacements, matchLines };
}

function countLinesBefore(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export interface DiffStats {
  additions: number;
  deletions: number;
}

export function diffStats(diff: string): DiffStats {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }
  return { additions, deletions };
}

function buildDiff(
  displayPath: string,
  previous: string,
  next: string,
  context = 3,
): string {
  return createTwoFilesPatch(
    displayPath,
    displayPath,
    previous,
    next,
    previous === '' ? 'new file' : 'before',
    next === '' ? 'deleted' : 'after',
    { context },
  );
}

async function readTextFile(
  absolutePath: string,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean; size: number }> {
  const info = await stat(absolutePath);
  if (!info.isFile()) {
    throw new ToolError(`Path is not a regular file: ${absolutePath}`);
  }
  const limit = Math.min(info.size, maxBytes);
  const handle = await open(absolutePath, 'r');
  try {
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer, 0, limit, 0);
    const slice = buffer.subarray(0, bytesRead);
    if (isProbablyBinary(slice)) {
      throw new ToolError(`Refusing to read binary file: ${absolutePath}`, {
        hint: 'Use bash with an appropriate binary-aware command if needed.',
      });
    }
    return {
      text: slice.toString('utf8'),
      truncated: info.size > bytesRead,
      size: info.size,
    };
  } finally {
    await handle.close();
  }
}

async function readOptionalText(absolutePath: string, maxBytes: number): Promise<string> {
  try {
    const info = await stat(absolutePath);
    if (!info.isFile()) return '';
    if (info.size > maxBytes) return '';
    return await readFile(absolutePath, 'utf8');
  } catch {
    return '';
  }
}

async function atomicWrite(absolutePath: string, content: string): Promise<void> {
  const directory = path.dirname(absolutePath);
  const temporary = path.join(directory, `.openagent-${randomBytes(6).toString('hex')}.tmp`);
  let mode = 0o644;
  try {
    mode = (await stat(absolutePath)).mode & 0o777;
  } catch {
    // New file: use the default mode.
  }

  try {
    await mkdir(directory, { recursive: true });
    const handle = await open(temporary, 'wx', mode);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporary, mode);
    await rename(temporary, absolutePath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new ToolError(`Failed to write ${absolutePath}: ${toError(error).message}`, { cause: error });
  }
}

function maxBytesFor(ctx: ToolContext): number {
  return ctx.config.permissions.maxFileSizeBytes > 0
    ? ctx.config.permissions.maxFileSizeBytes
    : DEFAULT_MAX_FILE_BYTES;
}

export const readFileTool = defineTool({
  name: 'read_file',
  description:
    'Read a UTF-8 text file from the workspace. Returns numbered lines. Use offset and limit for large files.',
  category: 'read',
  schema: readFileSchema,
  summarize: (input) => input.path,
  execute: async (input, ctx): Promise<ToolOutcome> => {
    const safe = await resolveSafePath(input.path, pathOptions(ctx, false));
    if (safe.isDirectory) {
      throw new ToolError(`Path is a directory: ${input.path}`, { hint: 'Use list_dir to inspect directories.' });
    }
    if (ctx.signal.aborted) throw new ToolError('Read aborted.');

    const maxBytes = maxBytesFor(ctx);
    const loaded = await readTextFile(safe.absolutePath, maxBytes);
    const allLines = loaded.text.split('\n');
    const totalLines = allLines.length;

    const offset = input.offset ?? 1;
    const limit = input.limit ?? 2_000;
    if (offset > totalLines) {
      return {
        content: `${safe.relativePath} has ${pluralize(totalLines, 'line')}; offset ${offset} is past the end.`,
      };
    }

    const startIndex = offset - 1;
    const endIndex = Math.min(totalLines, startIndex + limit);
    const selected = allLines.slice(startIndex, endIndex);
    const width = String(endIndex).length;
    const numbered = selected
      .map((line, index) => `${String(startIndex + index + 1).padStart(width, ' ')}\t${line}`)
      .join('\n');

    const notes: string[] = [];
    if (loaded.truncated) {
      notes.push(`File is ${formatBytes(loaded.size)}; only the first ${formatBytes(maxBytes)} were read.`);
    }
    if (startIndex > 0) notes.push(`${startIndex} earlier line(s) omitted.`);
    if (endIndex < totalLines) notes.push(`${totalLines - endIndex} later line(s) omitted.`);

    const header = `${safe.relativePath} (lines ${offset}-${endIndex} of ${totalLines})`;
    const footer = notes.length > 0 ? `\n[${notes.join(' ')}]` : '';
    return {
      content: `${header}:\n${numbered}${footer}`,
      metadata: {
        path: safe.relativePath,
        offset,
        endLine: endIndex,
        totalLines,
        truncated: loaded.truncated,
      },
    };
  },
});

export const writeFileTool = defineTool({
  name: 'write_file',
  description:
    'Create or overwrite a UTF-8 file. Returns a unified diff and requires approval. Use edit_file for targeted changes.',
  category: 'write',
  schema: writeFileSchema,
  summarize: (input) => `${input.path} (${formatBytes(byteLength(input.content))})`,
  preview: async (input, ctx) => {
    const safe = await resolveSafePath(input.path, pathOptions(ctx, true, true));
    const previous = await readOptionalText(safe.absolutePath, maxBytesFor(ctx) * 2);
    const diff = buildDiff(safe.relativePath, previous, input.content);
    const stats = diffStats(diff);
    return {
      summary: `${safe.exists ? 'Overwrite' : 'Create'} ${safe.relativePath} (+${stats.additions}/-${stats.deletions})`,
      diff,
      risk: safe.exists ? 'medium' : 'low',
    };
  },
  execute: async (input, ctx): Promise<ToolOutcome> => {
    const safe = await resolveSafePath(input.path, pathOptions(ctx, true, true));
    if (safe.isDirectory) {
      throw new ToolError(`Path is a directory: ${input.path}`);
    }
    if (!safe.exists && !input.create_dirs && !(await directoryExists(path.dirname(safe.absolutePath)))) {
      throw new ToolError(`Parent directory does not exist: ${path.dirname(safe.absolutePath)}`, {
        hint: 'Set create_dirs to true to create it.',
      });
    }

    const contentBytes = byteLength(input.content);
    const maxBytes = maxBytesFor(ctx);
    if (contentBytes > maxBytes) {
      throw new ToolError(
        `Refusing to write ${formatBytes(contentBytes)}; the configured limit is ${formatBytes(maxBytes)}.`,
        { hint: 'Raise permissions.maxFileSizeBytes or split the change.' },
      );
    }

    const previous = safe.exists ? await readOptionalText(safe.absolutePath, maxBytes * 2) : '';
    if (safe.exists && previous === input.content) {
      return { content: `No changes: ${safe.relativePath} already has the requested content.` };
    }

    await atomicWrite(safe.absolutePath, input.content);
    const diff = buildDiff(safe.relativePath, previous, input.content, ctx.config.ui.diffContext);
    const stats = diffStats(diff);
    const action = safe.exists ? 'Updated' : 'Created';
    return {
      content: `${action} ${safe.relativePath} (+${stats.additions}/-${stats.deletions}).\n\n${diff}`,
      diff,
      metadata: {
        path: safe.relativePath,
        bytes: contentBytes,
        additions: stats.additions,
        deletions: stats.deletions,
        created: !safe.exists,
      },
    };
  },
});

export const editFileTool = defineTool({
  name: 'edit_file',
  description:
    'Replace an exact string in a UTF-8 file. The match must be unique unless replace_all is true. '
    + 'Returns a unified diff and requires approval.',
  category: 'write',
  schema: editFileSchema,
  summarize: (input) => `${input.path}${input.replace_all ? ' (all occurrences)' : ''}`,
  preview: async (input, ctx) => {
    const safe = await resolveSafePath(input.path, pathOptions(ctx, true));
    const previous = await readFile(safe.absolutePath, 'utf8');
    const result = applySearchReplace(previous, input.old_string, input.new_string, input.replace_all);
    const diff = buildDiff(safe.relativePath, previous, result.newContent);
    const stats = diffStats(diff);
    return {
      summary: `Edit ${safe.relativePath} (${pluralize(result.replacements, 'replacement')}, +${stats.additions}/-${stats.deletions})`,
      diff,
      risk: 'medium',
    };
  },
  execute: async (input, ctx): Promise<ToolOutcome> => {
    if (input.old_string === input.new_string) {
      throw new ToolError('old_string and new_string are identical.');
    }
    const safe = await resolveSafePath(input.path, pathOptions(ctx, true));
    if (safe.isDirectory) {
      throw new ToolError(`Path is a directory: ${input.path}`);
    }

    const maxBytes = maxBytesFor(ctx);
    const loaded = await readTextFile(safe.absolutePath, maxBytes);
    if (loaded.truncated) {
      throw new ToolError(
        `Refusing to edit ${safe.relativePath}: file exceeds ${formatBytes(maxBytes)}.`,
        { hint: 'Increase permissions.maxFileSizeBytes or use write_file deliberately.' },
      );
    }

    const previous = loaded.text;
    const result = applySearchReplace(previous, input.old_string, input.new_string, input.replace_all);
    if (byteLength(result.newContent) > maxBytes) {
      throw new ToolError(`Edit would grow the file beyond ${formatBytes(maxBytes)}.`);
    }

    await atomicWrite(safe.absolutePath, result.newContent);
    const diff = buildDiff(safe.relativePath, previous, result.newContent, ctx.config.ui.diffContext);
    const stats = diffStats(diff);
    return {
      content:
        `Edited ${safe.relativePath} (${pluralize(result.replacements, 'replacement')}, `
        + `+${stats.additions}/-${stats.deletions}).\n\n${diff}`,
      diff,
      metadata: {
        path: safe.relativePath,
        replacements: result.replacements,
        matchLines: result.matchLines,
        additions: stats.additions,
        deletions: stats.deletions,
      },
    };
  },
});

interface TreeLine {
  depth: number;
  label: string;
}

export const listDirTool = defineTool({
  name: 'list_dir',
  description:
    'List a directory as a tree. Hidden files are excluded by default; dependency and build directories are always skipped.',
  category: 'read',
  schema: listDirSchema,
  summarize: (input) => input.path,
  execute: async (input, ctx): Promise<ToolOutcome> => {
    const safe = await resolveSafePath(input.path, pathOptions(ctx, false));
    if (!safe.isDirectory) {
      throw new ToolError(`Path is not a directory: ${input.path}`, { hint: 'Use read_file for files.' });
    }

    const lines: TreeLine[] = [];
    let truncated = false;

    const walk = async (absolute: string, depth: number): Promise<void> => {
      if (lines.length >= input.max_entries) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = await readdir(absolute, { withFileTypes: true });
      } catch (error) {
        lines.push({ depth, label: `[unreadable: ${toError(error).message}]` });
        return;
      }

      entries.sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        if (aDir !== bDir) return aDir - bDir;
        return a.name.localeCompare(b.name);
      });

      for (const entry of entries) {
        if (lines.length >= input.max_entries) {
          truncated = true;
          break;
        }
        if (!input.include_hidden && entry.name.startsWith('.')) continue;
        const fullPath = path.join(absolute, entry.name);
        const isDir = entry.isDirectory();

        if (isDir) {
          if (IGNORED_DIRECTORIES.has(entry.name)) {
            lines.push({ depth, label: `${entry.name}/ (skipped)` });
            continue;
          }
          lines.push({ depth, label: `${entry.name}/` });
          if (depth < input.depth) {
            await walk(fullPath, depth + 1);
          }
        } else if (entry.isSymbolicLink()) {
          lines.push({ depth, label: `${entry.name}@ (symlink)` });
        } else {
          let size = '';
          try {
            size = ` (${formatBytes((await lstat(fullPath)).size)})`;
          } catch {
            size = '';
          }
          lines.push({ depth, label: `${entry.name}${size}` });
        }
      }
    };

    await walk(safe.absolutePath, 0);
    const rendered = lines
      .map((line) => `${'  '.repeat(line.depth)}${line.label}`)
      .join('\n');

    const footer = truncated
      ? `\n[Showing the first ${input.max_entries} entries; more entries were omitted. Increase max_entries or narrow the path.]`
      : '';
    const displayPath = relativeDisplayPath(safe.absolutePath, ctx.workspace);
    return {
      content: `${displayPath === '.' ? '.' : `${displayPath}/`}:\n${rendered}${footer}`,
      metadata: { path: safe.relativePath, entries: lines.length, truncated },
    };
  },
});

export const filesystemTools = [readFileTool, writeFileTool, editFileTool, listDirTool] as const;

/** Git Status tool - shows working tree status */
export const gitStatusTool = defineTool({
  name: 'git_status',
  description:
    'Show the working tree status (files staged, unstaged, untracked). Requires approval for read-like output.',
  category: 'read',
  schema: z
    .object({
      path: z.string().default('.').describe('Repository path, relative to workspace.'),
    })
    .strict(),
  summarize: (input) => `git status in ${input.path}`,
  preview: async (input, ctx) => {
    const directory = input.path ?? '.';
    const safe = await resolveSafePath(directory, pathOptions(ctx, false));
    if (!safe.isDirectory) {
      throw new ToolError(`cwd is not a directory: ${directory}`);
    }
    return {
      summary: `$ git status`,
      details: `repo: ${relativeDisplayPath(safe.absolutePath, ctx.workspace)}`,
      risk: 'low',
    };
  },
  execute: async (input, ctx): Promise<ToolOutcome> => {
    const directory = input.path ?? '.';
    const safe = await resolveSafePath(directory, pathOptions(ctx, false));
    if (!safe.isDirectory) {
      throw new ToolError(`Path is not a directory: ${directory}`, { hint: 'Use read_file for files.' });
    }
    const result = await runProcess({
      command: 'git',
      args: ['status', '--porcelain'],
      cwd: safe.absolutePath,
      env: buildSandboxEnv(ctx),
      timeoutMs: ctx.config.permissions.maxBashTimeoutMs,
      maxOutputBytes: ctx.config.permissions.maxToolOutputBytes,
      signal: ctx.signal,
    });
    if (result.spawnError !== undefined) {
      // Not a git repo - return helpful message
      return {
        content: `ℹ No git repository found at ${safe.relativePath}.`,
        isError: false,
        metadata: { path: safe.relativePath, notGitRepo: true },
      };
    }
    const stdout = result.stdout.trim();
    if (stdout === '') {
      return {
        content: `✓ Working tree clean at ${safe.relativePath}.`,
        isError: false,
        metadata: { path: safe.relativePath, clean: true },
      };
    }
    // porcelain format: <status> <file>
    const lines = stdout.split('\n');
    const output = lines
      .map((line) => {
        const status = line.slice(0, 2);
        const file = line.slice(3);
        // Color-code based on status
        if (status.startsWith('M')) return `M ${file}`;
        if (status.startsWith('A')) return `A ${file}`;
        if (status.startsWith('D')) return `D ${file}`;
        if (status.startsWith('?')) return `? ${file}`;
        return ` ${file}`;
      })
      .join('\n');
    return {
      content: `Repository: ${safe.relativePath}\n${output}`,
      isError: false,
      metadata: { path: safe.relativePath, clean: false },
    };
  },
});

/** Git Diff tool - shows staged and unstaged changes */
export const gitDiffTool = defineTool({
  name: 'git_diff',
  description:
    'Show staged and unstaged changes in the working tree. Requires approval.',
  category: 'read',
  schema: z
    .object({
      path: z.string().default('.').describe('Repository path, relative to workspace.'),
      staged: z.boolean().default(false).describe('Show staged changes only when true.'),
    })
    .strict(),
  summarize: (input) => `git diff${input.staged ? ' --staged' : ''} in ${input.path}`,
  preview: async (input, ctx) => {
    const directory = input.path ?? '.';
    const safe = await resolveSafePath(directory, pathOptions(ctx, false));
    if (!safe.isDirectory) {
      throw new ToolError(`cwd is not a directory: ${directory}`);
    }
    return {
      summary: `$ git diff${input.staged ? ' --staged' : ''}`,
      details: `repo: ${relativeDisplayPath(safe.absolutePath, ctx.workspace)}`,
      risk: 'low',
    };
  },
  execute: async (input, ctx): Promise<ToolOutcome> => {
    const directory = input.path ?? '.';
    const safe = await resolveSafePath(directory, pathOptions(ctx, false));
    if (!safe.isDirectory) {
      throw new ToolError(`Path is not a directory: ${directory}`, { hint: 'Use read_file for files.' });
    }
    const stagedFlag = input.staged ? '--staged' : '';
    const result = await runProcess({
      command: 'git',
      args: ['diff', stagedFlag],
      cwd: safe.absolutePath,
      env: buildSandboxEnv(ctx),
      timeoutMs: ctx.config.permissions.maxBashTimeoutMs,
      maxOutputBytes: ctx.config.permissions.maxToolOutputBytes,
      signal: ctx.signal,
    });
    if (result.spawnError !== undefined) {
      return {
        content: `ℹ No git repository found at ${safe.relativePath}.`,
        isError: false,
        metadata: { path: safe.relativePath, notGitRepo: true },
      };
    }
    const stdout = result.stdout.trim();
    if (stdout === '') {
      return {
        content: `✓ No ${input.staged ? 'staged' : 'unstaged'} changes.`,
        isError: false,
        metadata: { path: safe.relativePath, clean: true },
      };
    }
    return {
      content: `Repository: ${safe.relativePath}\n${stdout}`,
      isError: false,
      metadata: { path: safe.relativePath, clean: false },
    };
  },
});

/** Exported for the UI: render a preview diff without touching disk. */
export function previewDiffForFiles(
  displayPath: string,
  before: string,
  after: string,
  context = 3,
): string {
  return truncateMiddle(buildDiff(displayPath, before, after, context), 100_000).text;
}

export function describeEditTarget(workspace: string, target: string): string {
  return relativeDisplayPath(target, workspace);
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}
