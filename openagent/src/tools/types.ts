import { z } from 'zod';
import type { OpenAgentConfig } from '../config/schema.js';
import type { Logger } from '../utils/logger.js';
import type { SafePathOptions } from '../utils/paths.js';
import type { ApprovalRequest, PermissionManager, RiskLevel, ToolCategory } from './permissions.js';

export interface ToolContext {
  workspace: string;
  config: OpenAgentConfig;
  permissions: PermissionManager;
  logger: Logger;
  /** Tool-call id assigned by the model SDK. */
  toolCallId: string;
  /** Aborts when the user presses Esc/Ctrl+C or the request times out. */
  signal: AbortSignal;
  sessionId?: string;
}

export interface ToolOutcome {
  /** Content returned to the model. */
  content: string;
  isError?: boolean;
  /** Unified diff shown by the UI. Never sent to the model unless included in content. */
  diff?: string;
  metadata?: Record<string, unknown>;
}

export interface ToolPreview {
  summary: string;
  diff?: string;
  details?: string;
  risk?: RiskLevel;
}

export type ToolKind = 'zod' | 'json';

export interface ToolSpec {
  name: string;
  description: string;
  category: ToolCategory;
  kind: ToolKind;
  /** Present when kind === "zod". */
  zodSchema?: z.ZodType<unknown>;
  /** Present when kind === "json" (used by MCP servers). */
  jsonSchemaDefinition?: Record<string, unknown>;
  summarize: (input: Record<string, unknown>) => string;
  preview?: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolPreview>;
  execute: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutcome>;
  /** Trust this tool without prompting (still subject to hard blocks). */
  autoApprove?: boolean;
}

export type ToolEvent =
  | {
      type: 'tool-start';
      id: string;
      name: string;
      category: ToolCategory;
      summary: string;
    }
  | {
      type: 'tool-approval';
      id: string;
      request: ApprovalRequest;
    }
  | {
      type: 'tool-approved';
      id: string;
      name: string;
      reason: string;
    }
  | {
      type: 'tool-denied';
      id: string;
      name: string;
      reason: string;
    }
  | {
      type: 'tool-result';
      id: string;
      name: string;
      content: string;
      isError: boolean;
      durationMs: number;
      diff?: string;
      metadata?: Record<string, unknown>;
    };

export type ToolEventSink = (event: ToolEvent) => void;

export interface ToolDefinition<S extends z.ZodType<unknown>> {
  name: string;
  description: string;
  category: ToolCategory;
  schema: S;
  summarize?: (input: z.output<S>) => string;
  preview?: (input: z.output<S>, ctx: ToolContext) => Promise<ToolPreview>;
  execute: (input: z.output<S>, ctx: ToolContext) => Promise<ToolOutcome>;
  autoApprove?: boolean;
}

/**
 * Define a Zod-powered built-in tool. The returned spec erases the concrete
 * input type so tools can live in a single registry, while each implementation
 * still receives a fully typed, validated input object.
 */
export function defineTool<S extends z.ZodType<unknown>>(definition: ToolDefinition<S>): ToolSpec {
  const schema = definition.schema;
  return {
    name: definition.name,
    description: definition.description,
    category: definition.category,
    kind: 'zod',
    zodSchema: schema,
    summarize: (input) => {
      if (definition.summarize === undefined) return definition.name;
      return definition.summarize(schema.parse(input));
    },
    ...(definition.preview === undefined
      ? {}
      : {
          preview: async (input: Record<string, unknown>, ctx: ToolContext): Promise<ToolPreview> =>
            definition.preview!(schema.parse(input), ctx),
        }),
    execute: async (input, ctx) => definition.execute(schema.parse(input), ctx),
    ...(definition.autoApprove === undefined ? {} : { autoApprove: definition.autoApprove }),
  };
}

export interface JsonToolDefinition {
  name: string;
  description: string;
  category: ToolCategory;
  jsonSchema: Record<string, unknown>;
  summarize?: (input: Record<string, unknown>) => string;
  preview?: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolPreview>;
  execute: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutcome>;
  autoApprove?: boolean;
}

/** Define a tool described by JSON Schema (used when bridging MCP tools). */
export function defineJsonTool(definition: JsonToolDefinition): ToolSpec {
  return {
    name: definition.name,
    description: definition.description,
    category: definition.category,
    kind: 'json',
    jsonSchemaDefinition: definition.jsonSchema,
    summarize: definition.summarize ?? ((input) => summarizeJsonInput(input)),
    ...(definition.preview === undefined
      ? {}
      : { preview: definition.preview }),
    execute: definition.execute,
    ...(definition.autoApprove === undefined ? {} : { autoApprove: definition.autoApprove }),
  };
}

export function summarizeJsonInput(input: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      const compact = value.replace(/\s+/g, ' ').trim();
      parts.push(`${key}=${compact.length > 60 ? `${compact.slice(0, 57)}…` : compact}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}=${String(value)}`);
    } else {
      parts.push(`${key}=[${Array.isArray(value) ? 'array' : 'object'}]`);
    }
    if (parts.length >= 4) break;
  }
  return parts.join(' ');
}

/** Build the path-policy options for a tool context. */
export function pathOptions(ctx: ToolContext, write: boolean, allowMissing = false): SafePathOptions {
  return {
    workspace: ctx.workspace,
    allowOutsideWorkspace: ctx.config.permissions.allowOutsideWorkspace,
    protectedPaths: ctx.config.permissions.protectedPaths,
    sensitivePaths: ctx.config.permissions.blockSensitiveReads
      ? ctx.config.permissions.sensitivePaths
      : [],
    write,
    allowMissing,
  };
}

export function errorOutcome(message: string, metadata?: Record<string, unknown>): ToolOutcome {
  return {
    content: `Error: ${message}`,
    isError: true,
    ...(metadata === undefined ? {} : { metadata }),
  };
}
