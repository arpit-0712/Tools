import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHash } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import type { McpServerConfig, OpenAgentConfig } from '../config/schema.js';
import { McpError, toError } from '../utils/errors.js';
import type { Logger } from '../utils/logger.js';
import { expandPath } from '../utils/paths.js';
import type { ToolOutcome } from './types.js';

export interface McpToolInfo {
  serverName: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  autoApprove: boolean;
}

export interface McpConnectionReport {
  serverName: string;
  connected: boolean;
  toolCount: number;
  error?: string;
}

/** Optional protocol features advertised by a connected server. */
export interface McpServerCapabilities {
  serverName: string;
  resources: boolean;
  prompts: boolean;
}

interface ServerConnection {
  client: Client;
  config: McpServerConfig;
  capabilities: McpServerCapabilities;
}

/**
 * Manages MCP client lifecycles and converts remote tools into results the
 * agent can consume. Connections are best-effort: one broken server never
 * prevents the rest of the CLI from starting.
 */
export class McpManager {
  private readonly connections = new Map<string, ServerConnection>();
  private readonly tools: McpToolInfo[] = [];
  private readonly logger: Logger;
  private readonly workspace: string;

  constructor(options: { workspace: string; logger: Logger }) {
    this.workspace = options.workspace;
    this.logger = options.logger;
  }

  get isConnected(): boolean {
    return this.connections.size > 0;
  }

  get serverNames(): string[] {
    return [...this.connections.keys()];
  }

  get toolInfos(): readonly McpToolInfo[] {
    return this.tools;
  }

  get capabilities(): readonly McpServerCapabilities[] {
    return [...this.connections.values()].map((connection) => connection.capabilities);
  }

  async connectAll(config: OpenAgentConfig): Promise<McpConnectionReport[]> {
    const reports: McpConnectionReport[] = [];
    const entries = Object.entries(config.mcpServers).filter(([, server]) => server.enabled);
    const results = await Promise.allSettled(
      entries.map(async ([name, server]) => await this.connectOne(name, server, config)),
    );

    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const result = results[index];
      if (entry === undefined || result === undefined) continue;
      const [name] = entry;
      if (result.status === 'fulfilled') {
        reports.push(result.value);
      } else {
        reports.push({
          serverName: name,
          connected: false,
          toolCount: 0,
          error: toError(result.reason).message,
        });
      }
    }
    return reports;
  }

  private async connectOne(
    name: string,
    server: McpServerConfig,
    config: OpenAgentConfig,
  ): Promise<McpConnectionReport> {
    const client = new Client(
      { name: 'openagent', version: '0.1.0' },
      { capabilities: {} },
    );

    try {
      if (server.transport === 'stdio') {
        if (server.command === undefined) {
          throw new McpError(`MCP server "${name}" has no command.`);
        }
        const transport = new StdioClientTransport({
          command: server.command,
          args: server.args,
          cwd: server.cwd === undefined ? this.workspace : resolvePath(this.workspace, expandPath(server.cwd)),
          env: this.buildMcpEnv(config, server),
          stderr: 'pipe',
        });
        const stderr = transport.stderr;
        if (stderr !== null) {
          stderr.on('data', (chunk: Buffer | string) => {
            const line = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            this.logger.child(`mcp:${name}`).debug(line.trimEnd());
          });
        }
        await client.connect(transport, { timeout: server.timeoutMs });
      } else {
        if (server.url === undefined) {
          throw new McpError(`MCP server "${name}" has no URL.`);
        }
        const url = new URL(server.url);
        const transport = server.transport === 'streamable-http'
          ? new StreamableHTTPClientTransport(url, {
              requestInit: { headers: server.headers },
            })
          : new SSEClientTransport(url, {
              requestInit: { headers: server.headers },
            });
        await client.connect(transport, { timeout: server.timeoutMs });
      }

      const capabilities: McpServerCapabilities = {
        serverName: name,
        resources: client.getServerCapabilities()?.resources !== undefined,
        prompts: client.getServerCapabilities()?.prompts !== undefined,
      };
      const listed = await client.listTools(undefined, { timeout: server.timeoutMs });
      const tools = listed.tools;
      this.connections.set(name, { client, config: server, capabilities });
      for (const tool of tools) {
        if (this.tools.some((existing) => existing.serverName === name && existing.name === tool.name)) {
          this.logger.warn(`MCP server "${name}" exposed a duplicate tool "${tool.name}"; keeping the first one.`);
          continue;
        }
        this.tools.push({
          serverName: name,
          name: tool.name,
          description: tool.description ?? `${tool.name} (via MCP server ${name})`,
          inputSchema: tool.inputSchema,
          autoApprove: server.autoApprove,
        });
      }

      this.logger.info(`MCP server "${name}" connected with ${tools.length} tool(s).`);
      return { serverName: name, connected: true, toolCount: tools.length };
    } catch (error) {
      try {
        await client.close();
      } catch {
        // Connection may have failed before it was established.
      }
      const message = toError(error).message;
      this.logger.warn(`MCP server "${name}" failed to connect: ${message}`);
      return { serverName: name, connected: false, toolCount: 0, error: message };
    }
  }

  private buildMcpEnv(config: OpenAgentConfig, server: McpServerConfig): Record<string, string> {
    const env: Record<string, string> = {};
    // Explicit config env always wins.
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (config.permissions.envAllowlist.includes(key)) env[key] = value;
    }
    for (const [key, value] of Object.entries(config.permissions.env)) env[key] = value;
    for (const [key, value] of Object.entries(server.env)) env[key] = value;
    return env;
  }

  async callTool(
    info: McpToolInfo,
    args: Record<string, unknown>,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<ToolOutcome> {
    const connection = this.connections.get(info.serverName);
    if (connection === undefined) {
      throw new McpError(`MCP server "${info.serverName}" is not connected.`);
    }

    try {
      const result = await connection.client.callTool(
        { name: info.name, arguments: args },
        undefined,
        {
          timeout: options.timeoutMs,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
      );

      const content = formatMcpContent(result);
      const structured = 'structuredContent' in result ? result.structuredContent : undefined;
      const structuredText = structured === undefined ? '' : `\n\nStructured result:\n${safeJson(structured)}`;
      const isError = result.isError === true;
      return {
        content: `${content}${structuredText}`.trim() || (isError ? 'MCP tool reported an error.' : 'MCP tool returned no content.'),
        isError,
        metadata: { server: info.serverName, tool: info.name },
      };
    } catch (error) {
      throw new McpError(
        `MCP tool "${info.serverName}/${info.name}" failed: ${toError(error).message}`,
        { cause: error },
      );
    }
  }

  async listResources(
    serverName: string,
    options: { cursor?: string; timeoutMs: number; signal?: AbortSignal },
  ): Promise<string> {
    const connection = this.requireConnection(serverName);
    try {
      const result = await connection.client.listResources(
        options.cursor === undefined ? undefined : { cursor: options.cursor },
        requestOptions(options),
      );
      if (result.resources.length === 0) return `MCP server "${serverName}" exposes no resources.`;
      const lines = result.resources.map((resource) => {
        const mime = resource.mimeType === undefined ? '' : ` (${resource.mimeType})`;
        const description = resource.description === undefined ? '' : `\n  ${resource.description}`;
        return `${resource.uri} — ${resource.name}${mime}${description}`;
      });
      const cursor = result.nextCursor === undefined ? '' : `\n[nextCursor: ${result.nextCursor}]`;
      return `${result.resources.length} resource(s) on "${serverName}":\n${lines.join('\n')}${cursor}`;
    } catch (error) {
      throw new McpError(
        `MCP resources/list failed for "${serverName}": ${toError(error).message}`,
        { cause: error },
      );
    }
  }

  async readResource(
    serverName: string,
    uri: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<string> {
    const connection = this.requireConnection(serverName);
    try {
      const result = await connection.client.readResource({ uri }, requestOptions(options));
      const parts: string[] = [];
      for (const content of result.contents) {
        if ('text' in content) {
          const mime = content.mimeType === undefined ? '' : ` (${content.mimeType})`;
          parts.push(`${content.uri}${mime}\n${content.text}`);
        } else {
          const mime = content.mimeType === undefined ? '' : `, ${content.mimeType}`;
          parts.push(`[binary resource ${content.uri}${mime}, ${content.blob.length} base64 chars]`);
        }
      }
      return parts.join('\n\n') || `Resource ${uri} returned no content.`;
    } catch (error) {
      throw new McpError(
        `MCP resources/read failed for "${serverName}" (${uri}): ${toError(error).message}`,
        { cause: error },
      );
    }
  }

  async listPrompts(
    serverName: string,
    options: { cursor?: string; timeoutMs: number; signal?: AbortSignal },
  ): Promise<string> {
    const connection = this.requireConnection(serverName);
    try {
      const result = await connection.client.listPrompts(
        options.cursor === undefined ? undefined : { cursor: options.cursor },
        requestOptions(options),
      );
      if (result.prompts.length === 0) return `MCP server "${serverName}" exposes no prompts.`;
      const lines = result.prompts.map((prompt) => {
        const description = prompt.description === undefined ? '' : ` — ${prompt.description}`;
        const args = prompt.arguments === undefined
          ? ''
          : `\n  args: ${prompt.arguments.map((arg) => {
              const required = arg.required === true ? '' : '?';
              return `${arg.name}${required}`;
            }).join(', ')}`;
        return `${prompt.name}${description}${args}`;
      });
      const cursor = result.nextCursor === undefined ? '' : `\n[nextCursor: ${result.nextCursor}]`;
      return `${result.prompts.length} prompt(s) on "${serverName}":\n${lines.join('\n')}${cursor}`;
    } catch (error) {
      throw new McpError(
        `MCP prompts/list failed for "${serverName}": ${toError(error).message}`,
        { cause: error },
      );
    }
  }

  async getPrompt(
    serverName: string,
    name: string,
    args: Record<string, string>,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<string> {
    const connection = this.requireConnection(serverName);
    try {
      const result = await connection.client.getPrompt(
        { name, arguments: args },
        requestOptions(options),
      );
      const rendered = result.messages.map((message) => {
        const content = formatMcpContent({ content: [message.content] });
        return `── ${message.role} ──\n${content}`;
      });
      return rendered.join('\n\n') || `Prompt "${name}" returned no messages.`;
    } catch (error) {
      throw new McpError(
        `MCP prompts/get failed for "${serverName}" (${name}): ${toError(error).message}`,
        { cause: error },
      );
    }
  }

  private requireConnection(serverName: string): ServerConnection {
    const connection = this.connections.get(serverName);
    if (connection === undefined) {
      throw new McpError(`MCP server "${serverName}" is not connected.`);
    }
    return connection;
  }

  async close(): Promise<void> {
    const clients = [...this.connections.values()];
    this.connections.clear();
    this.tools.length = 0;
    await Promise.allSettled(clients.map(async ({ client }) => await client.close()));
  }
}

function formatMcpContent(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result.content)) return '';
  const parts: string[] = [];
  for (const item of result.content) {
    if (!isRecord(item)) continue;
    const type = item.type;
    if (type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else if (type === 'image' && typeof item.mimeType === 'string') {
      parts.push(`[image: ${item.mimeType}]`);
    } else if (type === 'audio' && typeof item.mimeType === 'string') {
      parts.push(`[audio: ${item.mimeType}]`);
    } else if (type === 'resource') {
      const resource = item.resource;
      if (isRecord(resource)) {
        if (typeof resource.text === 'string') {
          parts.push(`[resource ${typeof resource.uri === 'string' ? resource.uri : ''}]\n${resource.text}`);
        } else if (typeof resource.blob === 'string') {
          parts.push(`[binary resource ${typeof resource.uri === 'string' ? resource.uri : ''}, ${resource.blob.length} base64 chars]`);
        }
      }
    } else if (type === 'resource_link') {
      parts.push(`[resource link ${typeof item.uri === 'string' ? item.uri : ''}]`);
    } else {
      parts.push(safeJson(item));
    }
  }
  return parts.join('\n\n');
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Convert MCP tool names into model-safe identifiers. */
export function mcpToolName(server: string, tool: string): string {
  const sanitize = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_');
  const full = `mcp__${sanitize(server)}__${sanitize(tool)}`;
  if (full.length <= 64) return full;
  // Truncation alone can make two long names collide. Append a stable digest
  // of the untruncated name so each remote tool keeps a unique identifier.
  const digest = createHash('sha256').update(full).digest('hex').slice(0, 10);
  return `${full.slice(0, 52)}__${digest}`;
}

function requestOptions(options: {
  timeoutMs: number;
  signal?: AbortSignal;
}): { timeout: number; signal?: AbortSignal } {
  return {
    timeout: options.timeoutMs,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
}
