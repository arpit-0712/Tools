import { jsonSchema, tool as aiTool, type ToolSet } from 'ai';
import type { JSONSchema7 } from '@ai-sdk/provider';
import { z } from 'zod';
import type { LoadedConfig } from '../config/loader.js';
import type { OpenAgentConfig } from '../config/schema.js';
import { toError, ToolError } from '../utils/errors.js';
import type { Logger } from '../utils/logger.js';
import { truncateMiddle } from '../utils/text.js';
import { bashTool } from './bash.js';
import { editFileTool, listDirTool, readFileTool, writeFileTool, gitDiffTool, gitStatusTool } from './filesystem.js';
import { McpManager, mcpToolName } from './mcp.js';
import { PermissionManager, categoryRisk, type ApprovalRequest, type ToolCategory } from './permissions.js';
import { loadPlugins } from './plugins.js';
import { globFilesTool, grepSearchTool } from './search.js';
import {
  defineJsonTool,
  summarizeJsonInput,
  type ToolContext,
  type ToolEvent,
  type ToolEventSink,
  type ToolOutcome,
  type ToolSpec,
} from './types.js';

export interface ToolRegistryOptions {
  config: OpenAgentConfig;
  workspace: string;
  profile: LoadedConfig['profile'];
  permissions: PermissionManager;
  logger: Logger;
  disabledTools: readonly string[];
  mcp?: McpManager;
  sessionId?: string;
  eventSink?: ToolEventSink;
}

export interface ToolDescriptor {
  name: string;
  description: string;
  category: ToolCategory;
  source: 'builtin' | 'plugin' | 'mcp';
}

/**
 * Central registry and permission interceptor. Tool executions are wrapped so
 * that model-visible results are text, failures become recoverable tool errors,
 * and every mutation is gated by PermissionManager.
 */
export class ToolRegistry {
  private readonly specs = new Map<string, ToolSpec>();
  private readonly options: ToolRegistryOptions;
  private eventSink: ToolEventSink | undefined;
  private readonly neverAborted = new AbortController().signal;

  constructor(options: ToolRegistryOptions) {
    this.options = options;
    this.eventSink = options.eventSink;
  }

  static async create(options: ToolRegistryOptions): Promise<ToolRegistry> {
    const registry = new ToolRegistry(options);
    await registry.initialize();
    return registry;
  }

  private async initialize(): Promise<void> {
    const builtins: ToolSpec[] = [
      readFileTool,
      writeFileTool,
      editFileTool,
      listDirTool,
      globFilesTool,
      grepSearchTool,
      bashTool,
      gitStatusTool,
      gitDiffTool,
    ];

    const plugins = this.options.config.tools.plugins.length > 0
      ? await loadPlugins(this.options.config, {
          workspace: this.options.workspace,
          logger: this.options.logger,
        })
      : [];

    const mcpSpecs = this.buildMcpSpecs();

    for (const spec of [...builtins, ...plugins, ...mcpSpecs]) {
      if (!this.isToolAllowed(spec.name)) continue;
      if (this.specs.has(spec.name)) {
        this.options.logger.warn(`Duplicate tool name "${spec.name}" ignored.`);
        continue;
      }
      this.specs.set(spec.name, spec);
    }

    this.options.logger.debug(`Tool registry ready with ${this.specs.size} tool(s).`);
  }

  private buildMcpSpecs(): ToolSpec[] {
    const manager = this.options.mcp;
    if (manager === undefined || !manager.isConnected) return [];

    const specs: ToolSpec[] = [];
    for (const info of manager.toolInfos) {
      const name = mcpToolName(info.serverName, info.name);
      const timeoutMs = this.options.config.mcpServers[info.serverName]?.timeoutMs ?? 30_000;
      specs.push({
        name,
        description: `[MCP:${info.serverName}/${info.name}] ${info.description}`,
        category: 'other',
        kind: 'json',
        jsonSchemaDefinition: info.inputSchema,
        summarize: (input) => summarizeJsonInput(input),
        execute: async (input, ctx): Promise<ToolOutcome> =>
          await manager.callTool(info, input, { timeoutMs, signal: ctx.signal }),
        autoApprove: info.autoApprove,
      });
    }

    // Expose optional MCP features as tools so the model can use resources and
    // prompts without the client needing bespoke UI for each server.
    for (const capability of manager.capabilities) {
      const server = capability.serverName;
      const serverConfig = this.options.config.mcpServers[server];
      const timeoutMs = serverConfig?.timeoutMs ?? 30_000;
      const autoApprove = serverConfig?.autoApprove ?? false;

      if (capability.resources) {
        specs.push(defineJsonTool({
          name: mcpToolName(server, 'list_resources'),
          description: `[MCP:${server}] List resources (documents, records, files) exposed by this MCP server.`,
          category: 'read',
          jsonSchema: {
            type: 'object',
            properties: {
              cursor: { type: 'string', description: 'Pagination cursor returned by a previous call.' },
            },
            additionalProperties: false,
          },
          summarize: () => `list resources on ${server}`,
          autoApprove,
          execute: async (input, ctx): Promise<ToolOutcome> => ({
            content: await manager.listResources(server, {
              ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
              timeoutMs,
              signal: ctx.signal,
            }),
          }),
        }));

        specs.push(defineJsonTool({
          name: mcpToolName(server, 'read_resource'),
          description: `[MCP:${server}] Read an MCP resource by URI. Use list_resources first to discover URIs.`,
          category: 'read',
          jsonSchema: {
            type: 'object',
            properties: {
              uri: { type: 'string', description: 'Resource URI from list_resources.' },
            },
            required: ['uri'],
            additionalProperties: false,
          },
          summarize: (input) => `read ${typeof input.uri === 'string' ? input.uri : 'resource'}`,
          autoApprove,
          execute: async (input, ctx): Promise<ToolOutcome> => {
            const uri = input.uri;
            if (typeof uri !== 'string' || uri.trim() === '') {
              throw new ToolError(`read_resource requires a non-empty "uri" string.`);
            }
            return { content: await manager.readResource(server, uri, { timeoutMs, signal: ctx.signal }) };
          },
        }));
      }

      if (capability.prompts) {
        specs.push(defineJsonTool({
          name: mcpToolName(server, 'list_prompts'),
          description: `[MCP:${server}] List prompt templates exposed by this MCP server.`,
          category: 'read',
          jsonSchema: {
            type: 'object',
            properties: {
              cursor: { type: 'string', description: 'Pagination cursor returned by a previous call.' },
            },
            additionalProperties: false,
          },
          summarize: () => `list prompts on ${server}`,
          autoApprove,
          execute: async (input, ctx): Promise<ToolOutcome> => ({
            content: await manager.listPrompts(server, {
              ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
              timeoutMs,
              signal: ctx.signal,
            }),
          }),
        }));

        specs.push(defineJsonTool({
          name: mcpToolName(server, 'get_prompt'),
          description: `[MCP:${server}] Render a prompt template by name. Use list_prompts first to discover names and arguments.`,
          category: 'read',
          jsonSchema: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Prompt name from list_prompts.' },
              arguments: {
                type: 'object',
                description: 'Template arguments as string values.',
                additionalProperties: { type: 'string' },
              },
            },
            required: ['name'],
            additionalProperties: false,
          },
          summarize: (input) => `prompt ${typeof input.name === 'string' ? input.name : ''}`.trim(),
          autoApprove,
          execute: async (input, ctx): Promise<ToolOutcome> => {
            const name = input.name;
            if (typeof name !== 'string' || name.trim() === '') {
              throw new ToolError(`get_prompt requires a non-empty "name" string.`);
            }
            const args: Record<string, string> = {};
            if (isRecord(input.arguments)) {
              for (const [key, value] of Object.entries(input.arguments)) {
                if (typeof value === 'string') args[key] = value;
              }
            }
            return { content: await manager.getPrompt(server, name, args, { timeoutMs, signal: ctx.signal }) };
          },
        }));
      }
    }
    return specs;
  }

  private isToolAllowed(name: string): boolean {
    if (this.options.disabledTools.includes(name)) return false;
    if (this.options.profile.toolsDeny.includes(name)) return false;
    const allow = this.options.profile.toolsAllow;
    if (allow.length > 0 && !allow.includes(name)) return false;
    return true;
  }

  setEventSink(sink: ToolEventSink | undefined): void {
    this.eventSink = sink;
  }

  get toolNames(): string[] {
    return [...this.specs.keys()];
  }

  get size(): number {
    return this.specs.size;
  }

  descriptors(): ToolDescriptor[] {
    return [...this.specs.values()].map((spec) => ({
      name: spec.name,
      description: spec.description,
      category: spec.category,
      source: spec.name.startsWith('mcp__') ? 'mcp' : spec.name in BUILTIN_NAMES ? 'builtin' : 'plugin',
    }));
  }

  getSpec(name: string): ToolSpec | undefined {
    return this.specs.get(name);
  }

  /** Convert registry entries into the ToolSet accepted by streamText. */
  toToolSet(): ToolSet {
    const tools: ToolSet = {};
    for (const [name, spec] of this.specs) {
      if (spec.kind === 'zod') {
        const schema = spec.zodSchema;
        if (schema === undefined) {
          this.options.logger.warn(`Tool "${name}" is missing its Zod schema; skipping.`);
          continue;
        }
        tools[name] = aiTool({
          description: spec.description,
          inputSchema: schema,
          execute: async (raw, execution) =>
            await this.executeSpec(spec, raw, execution.toolCallId, execution.abortSignal),
        });
      } else {
        if (spec.jsonSchemaDefinition === undefined) {
          this.options.logger.warn(`Tool "${name}" is missing its JSON schema; skipping.`);
          continue;
        }
        const jsonParameters = jsonSchema(spec.jsonSchemaDefinition as JSONSchema7);
        tools[name] = aiTool({
          description: spec.description,
          inputSchema: jsonParameters,
          execute: async (raw, execution) =>
            await this.executeSpec(spec, raw, execution.toolCallId, execution.abortSignal),
        });
      }
    }
    return tools;
  }

  private async executeSpec(
    spec: ToolSpec,
    rawInput: unknown,
    toolCallId: string,
    abortSignal: AbortSignal | undefined,
  ): Promise<string> {
    const startedAt = Date.now();

    let input: Record<string, unknown>;
    try {
      input = normalizeInput(spec, rawInput);
    } catch (error) {
      const message = toError(error).message;
      this.emit({
        type: 'tool-result',
        id: toolCallId,
        name: spec.name,
        content: `Error: invalid arguments for ${spec.name}: ${message}`,
        isError: true,
        durationMs: Date.now() - startedAt,
      });
      return `Error: invalid arguments for ${spec.name}: ${message}`;
    }

    const ctx: ToolContext = {
      workspace: this.options.workspace,
      config: this.options.config,
      permissions: this.options.permissions,
      logger: this.options.logger.child(`tool:${spec.name}`),
      toolCallId,
      signal: abortSignal ?? this.neverAborted,
      ...(this.options.sessionId === undefined ? {} : { sessionId: this.options.sessionId }),
    };

    const summary = safeSummarize(spec, input);
    this.emit({
      type: 'tool-start',
      id: toolCallId,
      name: spec.name,
      category: spec.category,
      summary,
    });

    if (ctx.signal.aborted) {
      const message = 'Operation aborted before the tool ran.';
      this.emit({ type: 'tool-result', id: toolCallId, name: spec.name, content: `Error: ${message}`, isError: true, durationMs: 0 });
      return `Error: ${message}`;
    }

    let preview;
    try {
      preview = spec.preview === undefined ? undefined : await spec.preview(input, ctx);
    } catch (error) {
      this.options.logger.debug(`Preview failed for ${spec.name}: ${toError(error).message}`);
      preview = undefined;
    }

    const request: ApprovalRequest = {
      id: toolCallId,
      toolName: spec.name,
      category: spec.category,
      summary: preview?.summary ?? summary,
      risk: preview?.risk ?? categoryRisk(spec.category),
      reason: `Tool "${spec.name}" performs a ${spec.category} operation.`,
      input,
      ...(preview?.diff === undefined ? {} : { diff: preview.diff }),
      ...(preview?.details === undefined ? {} : { details: preview.details }),
      ...(spec.autoApprove === undefined ? {} : { autoApprove: spec.autoApprove }),
    };

    this.emit({ type: 'tool-approval', id: toolCallId, request });

    let decision;
    try {
      decision = await this.options.permissions.check(request, ctx.signal);
    } catch (error) {
      const message = toError(error).message;
      this.emit({ type: 'tool-denied', id: toolCallId, name: spec.name, reason: message });
      return `Error: approval failed: ${message}`;
    }

    if (!decision.allowed) {
      this.emit({ type: 'tool-denied', id: toolCallId, name: spec.name, reason: decision.reason });
      return `Error: Permission denied for ${spec.name}: ${decision.reason}`;
    }
    this.emit({ type: 'tool-approved', id: toolCallId, name: spec.name, reason: decision.reason });

    let outcome: ToolOutcome;
    try {
      outcome = await spec.execute(input, ctx);
    } catch (error) {
      const message = toError(error).message;
      outcome = { content: `Error: ${message}`, isError: true };
    }

    const truncated = truncateMiddle(outcome.content, this.options.config.permissions.maxToolOutputBytes);
    const content = truncated.truncated
      ? `${truncated.text}\n[Tool output truncated to ${this.options.config.permissions.maxToolOutputBytes} bytes.]`
      : truncated.text;

    this.emit({
      type: 'tool-result',
      id: toolCallId,
      name: spec.name,
      content,
      isError: outcome.isError === true,
      durationMs: Date.now() - startedAt,
      ...(outcome.diff === undefined ? {} : { diff: outcome.diff }),
      ...(outcome.metadata === undefined ? {} : { metadata: outcome.metadata }),
    });

    return content;
  }

  private emit(event: ToolEvent): void {
    if (this.eventSink === undefined) return;
    try {
      this.eventSink(event);
    } catch (error) {
      this.options.logger.debug(`Tool event sink failed: ${toError(error).message}`);
    }
  }
}

const BUILTIN_NAMES: Readonly<Record<string, true>> = {
  read_file: true,
  write_file: true,
  edit_file: true,
  list_dir: true,
  glob_files: true,
  grep_search: true,
  bash: true,
};

function normalizeInput(spec: ToolSpec, raw: unknown): Record<string, unknown> {
  if (spec.kind === 'zod') {
    if (spec.zodSchema === undefined) throw new Error('Missing Zod schema.');
    const parsed = spec.zodSchema.parse(raw);
    if (!isRecord(parsed)) {
      throw new Error('Tool input must be an object.');
    }
    return parsed;
  }
  if (!isRecord(raw)) {
    throw new Error('Tool input must be an object.');
  }
  return raw;
}

function safeSummarize(spec: ToolSpec, input: Record<string, unknown>): string {
  try {
    return spec.summarize(input) || spec.name;
  } catch {
    return spec.name;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface CreateToolRegistryOptions {
  loaded: LoadedConfig;
  permissions: PermissionManager;
  logger: Logger;
  mcp?: McpManager;
  sessionId?: string;
  eventSink?: ToolEventSink;
}

export async function createToolRegistry(options: CreateToolRegistryOptions): Promise<ToolRegistry> {
  return await ToolRegistry.create({
    config: options.loaded.config,
    workspace: options.loaded.workspace,
    profile: options.loaded.profile,
    permissions: options.permissions,
    logger: options.logger,
    disabledTools: options.loaded.disabledTools,
    ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.eventSink === undefined ? {} : { eventSink: options.eventSink }),
  });
}

/** Create a permission manager wired to the loaded config and optional UI. */
export function createPermissionManager(
  loaded: LoadedConfig,
  options: { handler?: import('./permissions.js').ApprovalHandler; logger?: Logger } = {},
): PermissionManager {
  return new PermissionManager({
    permissions: loaded.config.permissions,
    mode: loaded.profile.permissionMode,
    autoApproveExtras: loaded.autoApproveExtras,
    ...(options.handler === undefined ? {} : { handler: options.handler }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
}

export { PermissionManager, categoryRisk } from './permissions.js';
export type {
  ApprovalHandler,
  ApprovalRequest,
  ApprovalResponse,
  PermissionDecision,
  ToolCategory,
} from './permissions.js';
export type { ToolContext, ToolEvent, ToolOutcome, ToolSpec } from './types.js';
export { McpManager } from './mcp.js';
export { applySearchReplace, diffStats } from './filesystem.js';
export { buildSandboxEnv, resolveShell } from './bash.js';
export { loadPlugins } from './plugins.js';
export { summarizeJsonInput };
export { z };
