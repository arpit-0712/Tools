import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configSchema, type ConfigInput } from '../src/config/schema.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { loadPlugins } from '../src/tools/plugins.js';
import { PermissionManager } from '../src/tools/permissions.js';
import type { ToolContext } from '../src/tools/types.js';
import { createLogger } from '../src/utils/logger.js';

const logger = createLogger('silent');

describe('plugin loading', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'openagent-plugins-'));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  function configWithPlugins(plugins: string[]): ReturnType<typeof configSchema.parse> {
    return configSchema.parse({
      ...DEFAULT_CONFIG,
      tools: { ...DEFAULT_CONFIG.tools, plugins },
    } as ConfigInput);
  }

  function context(config: ReturnType<typeof configSchema.parse>): ToolContext {
    return {
      workspace,
      config,
      permissions: new PermissionManager({ permissions: config.permissions, mode: 'bypass' }),
      logger,
      toolCallId: 'call-1',
      signal: new AbortController().signal,
    };
  }

  it('loads a plugin object and executes its tool', async () => {
    const pluginPath = path.join(workspace, 'plugin.mjs');
    await writeFile(pluginPath, [
      'export default {',
      "  name: 'test-plugin',",
      '  tools: [{',
      "    name: 'echo_text',",
      "    description: 'Echo text back.',",
      "    category: 'read',",
      "    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },",
      "    execute: async (input) => `echo:${input.text}`,",
      '  }],',
      '};',
      '',
    ].join('\n'));

    const config = configWithPlugins([pluginPath]);
    const specs = await loadPlugins(config, { workspace, logger });
    expect(specs).toHaveLength(1);

    const outcome = await specs[0]!.execute({ text: 'hi' }, context(config));
    expect(outcome.content).toBe('echo:hi');
    expect(specs[0]!.description).toContain('plugin:test-plugin');
  });

  it('supports factory exports', async () => {
    const pluginPath = path.join(workspace, 'factory.mjs');
    await writeFile(pluginPath, [
      'export default async (api) => ({',
      "  name: 'factory-plugin',",
      '  tools: [{',
      "    name: 'workspace_path',",
      "    description: 'Return the workspace path.',",
      '    execute: async () => api.workspace,',
      '  }],',
      '});',
      '',
    ].join('\n'));

    const config = configWithPlugins([pluginPath]);
    const specs = await loadPlugins(config, { workspace, logger });
    expect(specs).toHaveLength(1);

    const outcome = await specs[0]!.execute({}, context(config));
    expect(outcome.content).toBe(workspace);
  });

  it('skips invalid plugins without crashing startup', async () => {
    const invalid = path.join(workspace, 'invalid.mjs');
    await writeFile(invalid, 'export const nope = 1;\n');

    const config = configWithPlugins([invalid]);
    const specs = await loadPlugins(config, { workspace, logger });
    expect(specs).toHaveLength(0);
  });
});
