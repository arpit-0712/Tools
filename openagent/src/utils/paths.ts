import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import picomatch from 'picomatch';
import { ToolError } from './errors.js';

/** Expand `~` and environment variables in a config-supplied path. */
export function expandPath(input: string, home = os.homedir()): string {
  let result = input.trim();
  if (result === '~') return home;
  if (result.startsWith('~/') || result.startsWith('~\\')) {
    result = path.join(home, result.slice(2));
  }
  result = result.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name: string) => {
    const value = process.env[name];
    return value === undefined ? match : value;
  });
  return result;
}

export function resolveAbsolute(input: string, base = process.cwd()): string {
  const expanded = expandPath(input);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(base, expanded);
}

/** True when `child` is inside `parent` (or equal to it). */
export function isPathInside(child: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function relativeDisplayPath(target: string, workspace: string): string {
  const relative = path.relative(workspace, target);
  if (relative === '') return '.';
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) return relative;
  return target;
}

/**
 * Match a workspace-relative path against one or more glob patterns.
 * Patterns such as `.git/**` also match the directory itself.
 */
export function matchesAnyGlob(relativePath: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  const normalized = relativePath.split(path.sep).join('/');
  return patterns.some((pattern) => {
    const matcher = picomatch(pattern, { dot: true, nocase: process.platform === 'win32' });
    if (matcher(normalized)) return true;
    if (matcher(`${normalized}/`)) return true;
    // A literal directory pattern matches everything under it.
    const literal = pattern.replace(/\/\*\*$/, '');
    if (literal !== pattern && (normalized === literal || normalized.startsWith(`${literal}/`))) return true;
    return false;
  });
}

export interface SafePathOptions {
  workspace: string;
  allowOutsideWorkspace: boolean;
  /** Globs (workspace-relative) that may never be written. */
  protectedPaths?: readonly string[];
  /** Globs (workspace-relative) that may never be read. */
  sensitivePaths?: readonly string[];
  /** Whether the operation mutates the path; controls protected-path checks. */
  write?: boolean;
  /** Permit a path that does not exist yet (creates resolve against the parent). */
  allowMissing?: boolean;
}

export interface SafePathResult {
  absolutePath: string;
  relativePath: string;
  exists: boolean;
  isDirectory: boolean;
  realPath: string;
}

/**
 * Resolve a model-supplied path and enforce workspace boundaries, symlink
 * containment, and protected/sensitive path policies.
 */
export async function resolveSafePath(input: string, options: SafePathOptions): Promise<SafePathResult> {
  if (input.trim() === '') {
    throw new ToolError('Path must not be empty.');
  }
  const workspace = path.resolve(options.workspace);
  const target = resolveAbsolute(input, workspace);
  const relative = path.relative(workspace, target);

  if (!options.allowOutsideWorkspace && !isPathInside(target, workspace)) {
    throw new ToolError(
      `Path escapes the workspace: ${target}`,
      { hint: 'Use a path inside the workspace, or restart with permissions.allowOutsideWorkspace: true.' },
    );
  }

  let info: { exists: boolean; isDirectory: boolean; realPath: string };
  try {
    const stats = await stat(target);
    const real = await realpath(target);
    info = { exists: true, isDirectory: stats.isDirectory(), realPath: real };
  } catch (error) {
    const code = getErrorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    if (!options.allowMissing) {
      throw new ToolError(`Path does not exist: ${input}`);
    }
    const parent = path.dirname(target);
    let realParent: string;
    try {
      realParent = await realpath(parent);
    } catch {
      realParent = parent;
    }
    info = { exists: false, isDirectory: false, realPath: path.join(realParent, path.basename(target)) };
  }

  if (!options.allowOutsideWorkspace && !isPathInside(info.realPath, workspace)) {
    throw new ToolError(
      `Path escapes the workspace through a symbolic link: ${input}`,
      { hint: 'Disable the symlink or enable permissions.allowOutsideWorkspace.' },
    );
  }

  const normalizedRelative = relative.split(path.sep).join('/');
  if (options.write && options.protectedPaths && matchesAnyGlob(normalizedRelative, options.protectedPaths)) {
    throw new ToolError(
      `Path is protected from writes: ${input}`,
      { hint: 'Remove it from permissions.protectedPaths if this write is intentional.' },
    );
  }
  if (!options.write && options.sensitivePaths && matchesAnyGlob(normalizedRelative, options.sensitivePaths)) {
    throw new ToolError(
      `Path is marked sensitive and reads are blocked: ${input}`,
      { hint: 'Adjust permissions.sensitivePaths or permissions.blockSensitiveReads.' },
    );
  }

  return {
    absolutePath: target,
    relativePath: normalizedRelative,
    exists: info.exists,
    isDirectory: info.isDirectory,
    realPath: info.realPath,
  };
}

export async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

export function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** Lexically verify containment without touching the filesystem. */
export function assertWorkspaceContainment(target: string, workspace: string, allowOutside: boolean): void {
  if (!allowOutside && !isPathInside(target, workspace)) {
    throw new ToolError(`Path escapes the workspace: ${target}`);
  }
}
