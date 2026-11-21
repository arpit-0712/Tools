import { describe, expect, it } from 'vitest';
import { configSchema, type ConfigInput } from '../src/config/schema.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { mcpToolName } from '../src/tools/mcp.js';

describe('MCP tool naming', () => {
  it('uses the documented prefix for short names', () => {
    expect(mcpToolName('filesystem', 'read_file')).toBe('mcp__filesystem__read_file');
  });

  it('sanitizes characters that are unsafe in tool names', () => {
    expect(mcpToolName('my.server', 'read/file')).toBe('mcp__my_server__read_file');
  });

  it('keeps long names within 64 characters and collision-free', () => {
    const server = 's'.repeat(60);
    const first = mcpToolName(server, `${'a'.repeat(60)}-one`);
    const second = mcpToolName(server, `${'a'.repeat(60)}-two`);

    expect(first.length).toBeLessThanOrEqual(64);
    expect(second.length).toBeLessThanOrEqual(64);
    expect(first).not.toBe(second);
  });
});

describe('MCP transport configuration', () => {
  function parseMcp(server: Record<string, unknown>): ReturnType<typeof configSchema.parse> {
    return configSchema.parse({
      ...DEFAULT_CONFIG,
      mcpServers: { remote: server },
    } as ConfigInput);
  }

  it('accepts streamable HTTP and SSE transports', () => {
    const http = parseMcp({ transport: 'streamable-http', url: 'https://mcp.example.com/mcp' });
    expect(http.mcpServers.remote?.transport).toBe('streamable-http');

    const sse = parseMcp({ transport: 'sse', url: 'https://mcp.example.com/sse' });
    expect(sse.mcpServers.remote?.transport).toBe('sse');
  });

  it('requires a URL for both HTTP transports', () => {
    expect(() => parseMcp({ transport: 'streamable-http' })).toThrow(/url/i);
    expect(() => parseMcp({ transport: 'sse' })).toThrow(/url/i);
  });

  it('requires a command for stdio servers', () => {
    expect(() => parseMcp({ transport: 'stdio' })).toThrow(/command/i);
  });
});
