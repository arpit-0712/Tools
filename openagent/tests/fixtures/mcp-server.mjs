import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer(
  { name: 'openagent-fixture', version: '1.0.0' },
  { capabilities: { tools: {}, resources: {}, prompts: {} } },
);

server.registerTool(
  'echo',
  {
    description: 'Echo text back to the caller.',
    inputSchema: { text: z.string() },
  },
  async ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] }),
);

server.registerResource(
  'greeting',
  'fixture://greeting',
  { title: 'Greeting', description: 'A static greeting.', mimeType: 'text/plain' },
  async (uri) => ({
    contents: [{ uri: uri.href, text: 'hello from resource', mimeType: 'text/plain' }],
  }),
);

server.registerPrompt(
  'review',
  {
    title: 'Review',
    description: 'Review a code snippet.',
    argsSchema: { code: z.string() },
  },
  ({ code }) => ({
    messages: [{ role: 'user', content: { type: 'text', text: `review:${code}` } }],
  }),
);

await server.connect(new StdioServerTransport());
