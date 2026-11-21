import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configSchema, type ConfigInput } from '../src/config/schema.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { bashTool } from '../src/tools/bash.js';
import { listDirTool } from '../src/tools/filesystem.js';
import { PermissionManager } from '../src/tools/permissions.js';
import type { ToolContext } from '../src/tools/types.js';
import { createLogger } from '../src/utils/logger.js';

const logger = createLogger('silent');

describe('filesystem summaries at the workspace root', () => {
  let workspace: string;
  let ctx: ToolContext;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'openagent-fs-'));
    const config = configSchema.parse(DEFAULT_CONFIG as ConfigInput);
    ctx = {
      workspace,
      config,
      permissions: new PermissionManager({ permissions: config.permissions, mode: 'bypass' }),
      logger,
      toolCallId: 'call-1',
      signal: new AbortController().signal,
    };
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('renders the root as "." instead of an empty path', async () => {
    const outcome = await listDirTool.execute({ path: '.', depth: 1 }, ctx);
    expect(outcome.content.startsWith('.:\n')).toBe(true);
    expect(outcome.content).not.toContain('/:');
  });

  it('reports truncation without claiming an exact omitted count', async () => {
    for (let index = 0; index < 6; index += 1) {
      await writeFile(path.join(workspace, `file-${index}.txt`), String(index));
    }

    const outcome = await listDirTool.execute({ path: '.', depth: 1, max_entries: 2 }, ctx);
    expect(outcome.content).toMatch(/more entries were omitted/i);
    expect(outcome.metadata).toMatchObject({ truncated: true });
  });

  it('shows the workspace root as "." in the bash preview', async () => {
    const preview = await bashTool.preview!({ command: 'true' }, ctx);
    expect(preview.details).toContain('cwd: .');
    expect(preview.details).not.toContain('cwd: \n');
  });
});
