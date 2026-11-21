import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { OpenAgentConfig } from '../config/schema.js';
import { PluginError, toError } from '../utils/errors.js';
import type { Logger } from '../utils/logger.js';
import { expandPath, fileExists } from '../utils/paths.js';
import {
  defineJsonTool,
  summarizeJsonInput,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
} from './types.js';
import type { ToolCategory } from './permissions.js';

/** Contract available to plugin modules. */
export interface PluginApi {
  workspace: string;
  config: OpenAgentConfig;
  logger: Logger;
}

export interface PluginExecutionContext {
  workspace: string;
  signal: AbortSignal;
  toolCallId: string;
  logger: Logger;
}

export interface PluginTool {
  name: string;
  description: string;
  /** Either a Zod schema or a JSON Schema object. Defaults to a permissive object. */
  parameters?: unknown;
  category?: ToolCategory;
  autoApprove?: boolean;
  execute: (
    input: Record<string, unknown>,
    context: PluginExecutionContext,
  ) => Promise<string | PluginToolResult>;
}

export interface PluginToolResult {
  content: string;
  isError?: boolean;
  diff?: string;
  metadata?: Record<string, unknown>;
}

export interface OpenAgentPlugin {
  name: string;
  version?: string;
  tools: PluginTool[];
}

export type PluginFactory = (
  api: PluginApi,
) => OpenAgentPlugin | PluginTool[] | Promise<OpenAgentPlugin | PluginTool[]>;

const TOOL_CATEGORIES: ReadonlySet<string> = new Set(['read', 'write', 'execute', 'network', 'other']);

/**
 * Load plugin modules listed in `tools.plugins`. Modules may export a plugin
 * object, an array of tools, or a factory function. Each plugin is validated at
 * runtime; invalid tools are skipped with a warning instead of crashing the CLI.
 */
export async function loadPlugins(
  config: OpenAgentConfig,
  options: { workspace: string; logger: Logger },
): Promise<ToolSpec[]> {
  const specs: ToolSpec[] = [];
  const seen = new Set<string>();

  for (const specifier of config.tools.plugins) {
    const logger = options.logger.child(`plugin:${specifier}`);
    try {
      const moduleUrl = await resolveModuleUrl(specifier, options.workspace);
      const loaded: unknown = await import(moduleUrl);
      const exported = selectExport(loaded);
      if (exported === undefined) {
        throw new PluginError(`Plugin "${specifier}" has no default export or tools array.`);
      }

      const resolved = typeof exported === 'function'
        ? await (exported as PluginFactory)({ workspace: options.workspace, config, logger })
        : exported;

      const plugin = normalizePlugin(resolved, specifier);
      let added = 0;
      for (const tool of plugin.tools) {
        const toolName = tool.name;
        if (seen.has(toolName)) {
          logger.warn(`Skipping duplicate plugin tool "${toolName}".`);
          continue;
        }
        const spec = buildPluginToolSpec(tool, plugin.name, config, logger);
        specs.push(spec);
        seen.add(toolName);
        added += 1;
      }
      logger.info(`Loaded plugin "${plugin.name}" with ${added} tool(s).`);
    } catch (error) {
      logger.warn(`Failed to load plugin "${specifier}": ${toError(error).message}`);
    }
  }

  return specs;
}

async function resolveModuleUrl(specifier: string, workspace: string): Promise<string> {
  const trimmed = specifier.trim();
  if (trimmed === '') throw new PluginError('Plugin specifier is empty.');

  const looksLikePath = trimmed.startsWith('.') || trimmed.startsWith('/') || trimmed.startsWith('~');
  if (looksLikePath) {
    const absolute = path.isAbsolute(trimmed)
      ? trimmed
      : path.resolve(workspace, expandPath(trimmed));
    if (!(await fileExists(absolute))) {
      throw new PluginError(`Plugin module not found: ${absolute}`);
    }
    return pathToFileURL(absolute).href;
  }

  // Bare package specifiers resolve from the workspace so project-local
  // dependencies work, not just openagent's own node_modules.
  const require = createRequire(path.join(workspace, '__openagent_plugin_resolver__.js'));
  try {
    return pathToFileURL(require.resolve(trimmed)).href;
  } catch (error) {
    throw new PluginError(`Could not resolve plugin package "${trimmed}": ${toError(error).message}`, {
      cause: error,
    });
  }
}

function selectExport(module: unknown): unknown {
  if (!isRecord(module)) return module;
  if ('default' in module && module.default !== undefined) return module.default;
  if ('tools' in module || 'plugin' in module) return module;
  return undefined;
}

function normalizePlugin(value: unknown, specifier: string): OpenAgentPlugin {
  if (Array.isArray(value)) {
    return { name: specifier, tools: value.map((item) => validateTool(item, specifier)) };
  }
  if (!isRecord(value)) {
    throw new PluginError(`Plugin "${specifier}" must export an object, an array of tools, or a factory.`);
  }

  const toolsValue = 'tools' in value ? value.tools : undefined;
  if (!Array.isArray(toolsValue)) {
    throw new PluginError(`Plugin "${specifier}" must expose a tools array.`);
  }
  const name = typeof value.name === 'string' && value.name.trim() !== '' ? value.name.trim() : specifier;
  return {
    name,
    ...(typeof value.version === 'string' ? { version: value.version } : {}),
    tools: toolsValue.map((item) => validateTool(item, name)),
  };
}

function validateTool(value: unknown, pluginName: string): PluginTool {
  if (!isRecord(value)) {
    throw new PluginError(`Plugin "${pluginName}" contains a non-object tool definition.`);
  }
  const name = value.name;
  if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    throw new PluginError(`Plugin "${pluginName}" has an invalid tool name: ${String(name)}`);
  }
  if (typeof value.description !== 'string' || value.description.trim() === '') {
    throw new PluginError(`Plugin tool "${name}" needs a non-empty description.`);
  }
  if (typeof value.execute !== 'function') {
    throw new PluginError(`Plugin tool "${name}" needs an execute function.`);
  }
  const category = typeof value.category === 'string' && TOOL_CATEGORIES.has(value.category)
    ? (value.category as ToolCategory)
    : 'other';

  return {
    name,
    description: value.description,
    ...(value.parameters === undefined ? {} : { parameters: value.parameters }),
    category,
    ...(typeof value.autoApprove === 'boolean' ? { autoApprove: value.autoApprove } : {}),
    execute: async (input, context) => await (value.execute as PluginTool['execute'])(input, context),
  };
}

function buildPluginToolSpec(
  tool: PluginTool,
  pluginName: string,
  config: OpenAgentConfig,
  logger: Logger,
): ToolSpec {
  const parameters = tool.parameters;
  const zodSchema = isZodLike(parameters) ? parameters : undefined;
  const jsonSchema = !zodSchema && isJsonSchema(parameters)
    ? parameters
    : !zodSchema && parameters === undefined
      ? { type: 'object', additionalProperties: true }
      : undefined;

  if (zodSchema === undefined && jsonSchema === undefined) {
    throw new PluginError(`Plugin tool "${tool.name}" parameters must be a Zod schema or a JSON Schema object.`);
  }

  const timeoutMs = config.tools.pluginTimeoutMs;
  const execute = async (
    input: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolOutcome> => {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    try {
      const work = Promise.resolve(
        tool.execute(input, {
          workspace: ctx.workspace,
          signal: controller.signal,
          toolCallId: ctx.toolCallId,
          logger,
        }),
      );
      const timed = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new PluginError(`Plugin tool "${tool.name}" timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref();
      });
      const result = await Promise.race([work, timed]);
      return normalizeToolResult(result, tool.name);
    } catch (error) {
      if (error instanceof PluginError) throw error;
      throw new PluginError(`Plugin tool "${tool.name}" failed: ${toError(error).message}`, { cause: error });
    } finally {
      if (timer) clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
    }
  };

  if (zodSchema !== undefined) {
    return {
      name: tool.name,
      description: `[plugin:${pluginName}] ${tool.description}`,
      category: tool.category ?? 'other',
      kind: 'zod',
      zodSchema,
      summarize: (input) => summarizeJsonInput(input),
      execute,
      ...(tool.autoApprove === undefined ? {} : { autoApprove: tool.autoApprove }),
    };
  }

  return defineJsonTool({
    name: tool.name,
    description: `[plugin:${pluginName}] ${tool.description}`,
    category: tool.category ?? 'other',
    jsonSchema: jsonSchema ?? { type: 'object', additionalProperties: true },
    summarize: (input) => summarizeJsonInput(input),
    execute,
    ...(tool.autoApprove === undefined ? {} : { autoApprove: tool.autoApprove }),
  });
}

function normalizeToolResult(value: unknown, toolName: string): ToolOutcome {
  if (typeof value === 'string') return { content: value };
  if (isRecord(value) && typeof value.content === 'string') {
    return {
      content: value.content,
      ...(typeof value.isError === 'boolean' ? { isError: value.isError } : {}),
      ...(typeof value.diff === 'string' ? { diff: value.diff } : {}),
      ...(isRecord(value.metadata) ? { metadata: value.metadata } : {}),
    };
  }
  throw new PluginError(`Plugin tool "${toolName}" must return a string or { content: string }.`);
}

function isZodLike(value: unknown): value is z.ZodType<unknown> {
  return isRecord(value)
    && typeof value.parse === 'function'
    && typeof value.safeParse === 'function';
}

function isJsonSchema(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.type === 'string';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
