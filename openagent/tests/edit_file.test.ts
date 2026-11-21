import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, type ConfigInput } from '../src/config/schema.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { applySearchReplace, diffStats, editFileTool, writeFileTool } from '../src/tools/filesystem.js';
import { PermissionManager } from '../src/tools/permissions.js';
import type { ToolContext } from '../src/tools/types.js';
import { createLogger } from '../src/utils/logger.js';

const created: string[] = [];
const config = configSchema.parse(DEFAULT_CONFIG as ConfigInput);

async function tempWorkspace(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openagent-edit-'));
  created.push(root);
  return root;
}

function context(workspace: string): ToolContext {
  return {
    workspace,
    config,
    permissions: new PermissionManager({ permissions: config.permissions, mode: 'bypass' }),
    logger: createLogger('silent'),
    toolCallId: 'call-test',
    signal: new AbortController().signal,
  };
}

afterEach(async () => {
  await Promise.all(created.splice(0).map(async (directory) => await rm(directory, { recursive: true, force: true })));
});

describe('applySearchReplace', () => {
  it('replaces a unique match and reports its line', () => {
    const content = 'alpha\nbeta\ngamma\n';
    const result = applySearchReplace(content, 'beta', 'BETA', false);

    expect(result.newContent).toBe('alpha\nBETA\ngamma\n');
    expect(result.replacements).toBe(1);
    expect(result.matchLines).toEqual([2]);
  });

  it('rejects an ambiguous match unless replace_all is enabled', () => {
    const content = 'value = 1;\nvalue = 2;\n';
    expect(() => applySearchReplace(content, 'value', 'item', false)).toThrow(/matched 2 times/);

    const all = applySearchReplace(content, 'value', 'item', true);
    expect(all.newContent).toBe('item = 1;\nitem = 2;\n');
    expect(all.replacements).toBe(2);
  });

  it('rejects a missing match instead of silently doing nothing', () => {
    expect(() => applySearchReplace('hello\n', 'goodbye', 'x', false)).toThrow(/not found/);
  });

  it('rejects no-op edits', () => {
    expect(() => applySearchReplace('hello\n', 'hello', 'hello', false)).toThrow(/identical/);
  });

  it('preserves newlines, indentation, and unicode exactly', () => {
    const content = 'function café() {\n  return "☕";\n}\n';
    const result = applySearchReplace(content, '  return "☕";', '  return "tea";', false);
    expect(result.newContent).toBe('function café() {\n  return "tea";\n}\n');
  });
});

describe('edit_file tool', () => {
  it('edits a file on disk and returns a unified diff with metadata', async () => {
    const workspace = await tempWorkspace();
    const file = path.join(workspace, 'sample.ts');
    await writeFile(file, 'export const answer = 41;\n', 'utf8');

    const outcome = await editFileTool.execute(
      { path: 'sample.ts', old_string: '41', new_string: '42', replace_all: false },
      context(workspace),
    );

    expect(await readFile(file, 'utf8')).toBe('export const answer = 42;\n');
    expect(outcome.isError).toBeUndefined();
    expect(outcome.diff).toContain('+export const answer = 42;');
    expect(outcome.metadata?.replacements).toBe(1);
    expect(outcome.metadata?.matchLines).toEqual([1]);
    expect(diffStats(outcome.diff ?? '')).toEqual({ additions: 1, deletions: 1 });
  });

  it('replaces every occurrence when replace_all is true', async () => {
    const workspace = await tempWorkspace();
    await writeFile(path.join(workspace, 'multi.txt'), 'one two one two one\n', 'utf8');

    const outcome = await editFileTool.execute(
      { path: 'multi.txt', old_string: 'one', new_string: 'three', replace_all: true },
      context(workspace),
    );

    expect(await readFile(path.join(workspace, 'multi.txt'), 'utf8')).toBe('three two three two three\n');
    expect(outcome.metadata?.replacements).toBe(3);
  });

  it('does not modify the file when the match is ambiguous', async () => {
    const workspace = await tempWorkspace();
    const file = path.join(workspace, 'ambiguous.txt');
    const original = 'value\nvalue\n';
    await writeFile(file, original, 'utf8');

    await expect(
      editFileTool.execute(
        { path: 'ambiguous.txt', old_string: 'value', new_string: 'item', replace_all: false },
        context(workspace),
      ),
    ).rejects.toThrow(/matched 2 times/);
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('rejects missing files, protected paths, and oversized edits', async () => {
    const workspace = await tempWorkspace();
    await mkdir(path.join(workspace, '.git'), { recursive: true });
    await writeFile(path.join(workspace, '.git', 'config'), '[core]\n', 'utf8');

    await expect(
      editFileTool.execute(
        { path: 'missing.txt', old_string: 'a', new_string: 'b', replace_all: false },
        context(workspace),
      ),
    ).rejects.toThrow();

    await expect(
      editFileTool.execute(
        { path: '.git/config', old_string: 'core', new_string: 'core2', replace_all: false },
        context(workspace),
      ),
    ).rejects.toThrow(/protected/i);
  });

  it('refuses to edit a file that exceeds the configured limit', async () => {
    const workspace = await tempWorkspace();
    const file = path.join(workspace, 'big.txt');
    await writeFile(file, '0123456789'.repeat(20), 'utf8');

    const smallLimit = configSchema.parse({
      ...DEFAULT_CONFIG,
      permissions: { ...config.permissions, maxFileSizeBytes: 50 },
    } as ConfigInput);
    const ctx: ToolContext = {
      workspace,
      config: smallLimit,
      permissions: new PermissionManager({ permissions: smallLimit.permissions, mode: 'bypass' }),
      logger: createLogger('silent'),
      toolCallId: 'call-big',
      signal: new AbortController().signal,
    };

    await expect(
      editFileTool.execute(
        { path: 'big.txt', old_string: '0123', new_string: '9999', replace_all: false },
        ctx,
      ),
    ).rejects.toThrow(/exceeds/);
  });

  it('preserves the existing file mode when writing', async () => {
    const workspace = await tempWorkspace();
    const file = path.join(workspace, 'executable.sh');
    await writeFile(file, '#!/bin/sh\necho old\n', 'utf8');
    await chmod(file, 0o755);

    await editFileTool.execute(
      { path: 'executable.sh', old_string: 'old', new_string: 'new', replace_all: false },
      context(workspace),
    );

    const mode = (await stat(file)).mode & 0o777;
    expect(mode).toBe(0o755);
  });

  it('write_file creates parent directories and reports the diff', async () => {
    const workspace = await tempWorkspace();

    const outcome = await writeFileTool.execute(
      { path: 'src/nested/new.ts', content: 'export const x = 1;\n', create_dirs: true },
      context(workspace),
    );

    expect(await readFile(path.join(workspace, 'src/nested/new.ts'), 'utf8')).toBe('export const x = 1;\n');
    expect(outcome.content).toContain('Created src/nested/new.ts');
    expect(outcome.metadata?.created).toBe(true);
  });
});
