import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configSchema, type ConfigInput } from '../src/config/schema.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { PermissionManager } from '../src/tools/permissions.js';
import { grepSearchTool } from '../src/tools/search.js';
import type { ToolContext } from '../src/tools/types.js';
import { createLogger } from '../src/utils/logger.js';

const logger = createLogger('silent');

function buildContext(workspace: string, blockSensitiveReads: boolean): ToolContext {
  const config = configSchema.parse({
    ...DEFAULT_CONFIG,
    permissions: { ...DEFAULT_CONFIG.permissions, blockSensitiveReads },
  } as ConfigInput);
  return {
    workspace,
    config,
    permissions: new PermissionManager({ permissions: config.permissions, mode: 'bypass' }),
    logger,
    toolCallId: 'call-1',
    signal: new AbortController().signal,
  };
}

describe('grep_search sensitive-path protection', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'openagent-search-'));
    await mkdir(path.join(workspace, 'src'), { recursive: true });
    await writeFile(path.join(workspace, '.env'), 'API_TOKEN=SUPERSECRET-do-not-leak\n');
    await writeFile(path.join(workspace, 'src', 'app.ts'), "export const token = 'SUPERSECRET-public';\n");
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('filters sensitive files from recursive content searches', async () => {
    const ctx = buildContext(workspace, true);
    const outcome = await grepSearchTool.execute(
      { pattern: 'SUPERSECRET', path: '.', include_hidden: true },
      ctx,
    );

    expect(outcome.content).toContain('src/app.ts');
    expect(outcome.content).not.toContain('do-not-leak');
    expect(outcome.content).toMatch(/sensitive file match/);
    expect(outcome.metadata).toMatchObject({ suppressed: 1 });
  });

  it('refuses a sensitive file when it is the explicit target', async () => {
    const ctx = buildContext(workspace, true);
    await expect(
      grepSearchTool.execute({ pattern: 'SUPERSECRET', path: '.env' }, ctx),
    ).rejects.toThrow(/sensitive/i);
  });

  it('does not filter when blockSensitiveReads is disabled', async () => {
    const ctx = buildContext(workspace, false);
    const outcome = await grepSearchTool.execute(
      { pattern: 'SUPERSECRET', path: '.', include_hidden: true },
      ctx,
    );

    expect(outcome.content).toContain('.env');
    expect(outcome.content).toContain('do-not-leak');
  });
});
