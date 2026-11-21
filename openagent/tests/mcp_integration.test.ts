import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveProfile } from '../src/config/loader.js';
import { configSchema, type ConfigInput } from '../src/config/schema.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { ToolRegistry } from '../src/tools/index.js';
import { McpManager } from '../src/tools/mcp.js';
import { PermissionManager } from '../src/tools/permissions.js';
import type { ToolContext } from '../src/tools/types.js';
import { createLogger } from '../src/utils/logger.js';

const logger = createLogger('silent');
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mcp-server.mjs');

describe('MCP stdio integration', () => {
  it('connects, bridges tools, and exposes resources and prompts', async () => {
    const config = configSchema.parse({
      ...DEFAULT_CONFIG,
      mcpServers: {
        fixture: {
          transport: 'stdio',
          command: process.execPath,
          args: [fixture],
          timeoutMs: 10_000,
        },
      },
    } as ConfigInput);

    const manager = new McpManager({ workspace: process.cwd(), logger });
    try {
      const reports = await manager.connectAll(config);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ serverName: 'fixture', connected: true, toolCount: 1 });

      expect(manager.capabilities).toEqual([
        { serverName: 'fixture', resources: true, prompts: true },
      ]);

      const echo = manager.toolInfos.find((info) => info.name === 'echo');
      expect(echo).toBeDefined();
      const toolResult = await manager.callTool(echo!, { text: 'hi' }, { timeoutMs: 5_000 });
      expect(toolResult.content).toBe('echo:hi');

      const resources = await manager.listResources('fixture', { timeoutMs: 5_000 });
      expect(resources).toContain('fixture://greeting');
      expect(resources).toContain('A static greeting.');

      const resource = await manager.readResource('fixture', 'fixture://greeting', { timeoutMs: 5_000 });
      expect(resource).toContain('hello from resource');

      const prompts = await manager.listPrompts('fixture', { timeoutMs: 5_000 });
      expect(prompts).toContain('review');

      const prompt = await manager.getPrompt('fixture', 'review', { code: 'const x = 1;' }, { timeoutMs: 5_000 });
      expect(prompt).toContain('review:const x = 1;');

      const permissions = new PermissionManager({ permissions: config.permissions, mode: 'bypass' });
      const registry = await ToolRegistry.create({
        config,
        workspace: process.cwd(),
        profile: resolveProfile(config, 'local'),
        permissions,
        logger,
        disabledTools: [],
        mcp: manager,
      });

      expect(registry.toolNames).toEqual(expect.arrayContaining([
        'mcp__fixture__echo',
        'mcp__fixture__list_resources',
        'mcp__fixture__read_resource',
        'mcp__fixture__list_prompts',
        'mcp__fixture__get_prompt',
      ]));

      const readResource = registry.getSpec('mcp__fixture__read_resource');
      expect(readResource).toBeDefined();
      const ctx: ToolContext = {
        workspace: process.cwd(),
        config,
        permissions,
        logger,
        toolCallId: 'test-call',
        signal: new AbortController().signal,
      };
      const outcome = await readResource!.execute({ uri: 'fixture://greeting' }, ctx);
      expect(outcome.content).toContain('hello from resource');
    } finally {
      await manager.close();
    }
  }, 20_000);
});
