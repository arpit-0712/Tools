import { readFile, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { ConfigError } from '../utils/errors.js';
import { fileExists, expandPath } from '../utils/paths.js';
import { DEFAULT_CONFIG, DEFAULT_CONFIG_FILENAME, GLOBAL_CONFIG_FILENAME } from './defaults.js';
import {
  configSchema,
  logLevelSchema,
  permissionModeSchema,
  type LogLevel,
  type OpenAgentConfig,
  type PermissionMode,
  type ProviderConfig,
} from './schema.js';

export interface CliOverrides {
  profile?: string;
  provider?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  maxSteps?: number;
  contextWindow?: number;
  permissionMode?: PermissionMode;
  autoApprove?: string[];
  systemPrompt?: string;
  disableTools?: string[];
  disableMcp?: boolean;
  logLevel?: LogLevel;
}

export interface LoadConfigOptions {
  cwd: string;
  configPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  cli?: CliOverrides;
}

export interface ResolvedProfile {
  name: string;
  displayName: string;
  providerId: string;
  provider: ProviderConfig;
  model: string;
  temperature: number | undefined;
  topP: number | undefined;
  maxTokens: number | undefined;
  maxSteps: number;
  contextWindow: number;
  compactionThreshold: number;
  systemPrompt: string | undefined;
  toolsAllow: string[];
  toolsDeny: string[];
  permissionMode: PermissionMode;
}

export interface LoadedConfig {
  config: OpenAgentConfig;
  profile: ResolvedProfile;
  workspace: string;
  sources: string[];
  overrides: CliOverrides;
  disabledTools: string[];
  mcpEnabled: boolean;
  autoApproveExtras: string[];
}

export interface ConfigPaths {
  global: string;
  projectNested: string;
  projectRoot: string;
  explicit: string | undefined;
}

export function getConfigPaths(options: {
  cwd: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
}): ConfigPaths {
  const home = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const explicitRaw = options.configPath ?? env.OPENAGENT_CONFIG;
  const explicit = explicitRaw === undefined || explicitRaw.trim() === ''
    ? undefined
    : path.resolve(options.cwd, expandPath(explicitRaw, home));

  return {
    global: path.join(home, '.openagent', GLOBAL_CONFIG_FILENAME),
    projectNested: path.join(options.cwd, '.openagent', GLOBAL_CONFIG_FILENAME),
    projectRoot: path.join(options.cwd, DEFAULT_CONFIG_FILENAME),
    explicit,
  };
}

/** Parse one YAML config file into a plain object, with readable diagnostics. */
export async function parseConfigFile(filePath: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Could not read config file: ${filePath}`, {
      hint: reason,
      cause: error,
    });
  }

  if (raw.trim() === '') return {};

  let parsed: unknown;
  try {
    parsed = YAML.parse(raw, { strict: true, uniqueKeys: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Invalid YAML in ${filePath}: ${reason}`, { cause: error });
  }

  if (parsed === null || parsed === undefined) return {};
  if (!isPlainObject(parsed)) {
    throw new ConfigError(`Config file must contain a YAML mapping at the top level: ${filePath}`);
  }
  return parsed;
}

/**
 * Load and validate configuration using the documented hierarchy:
 * defaults -> ~/.openagent/config.yaml -> ./.openagent/config.yaml -> ./.openagent.yaml -> CLI flags.
 *
 * An explicit `--config` file replaces the project layers but still merges over
 * global defaults. `OPENAGENT_CONFIG` behaves the same as `--config`.
 */
export async function loadConfig(options: LoadConfigOptions): Promise<LoadedConfig> {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? os.homedir();
  const cwd = path.resolve(options.cwd);
  const paths = getConfigPaths({ cwd, homeDir: home, env, configPath: options.configPath });

  const layers: Array<{ path: string; value: Record<string, unknown> }> = [];

  if (paths.explicit === undefined) {
    const candidates = [paths.global, paths.projectNested, paths.projectRoot];
    for (const candidate of candidates) {
      if (await fileExists(candidate)) {
        layers.push({ path: candidate, value: await parseConfigFile(candidate) });
      }
    }
  } else {
    if (!(await fileExists(paths.explicit))) {
      throw new ConfigError(`Config file not found: ${paths.explicit}`, {
        hint: 'Pass an existing path via --config or remove OPENAGENT_CONFIG.',
      });
    }
    if (await fileExists(paths.global)) {
      layers.push({ path: paths.global, value: await parseConfigFile(paths.global) });
    }
    layers.push({ path: paths.explicit, value: await parseConfigFile(paths.explicit) });
  }

  let merged: Record<string, unknown> = cloneValue(DEFAULT_CONFIG as Record<string, unknown>);
  for (const layer of layers) {
    const interpolated = interpolateEnv(layer.value, env, layer.path);
    if (!isPlainObject(interpolated)) {
      throw new ConfigError(`Config file must contain a YAML mapping at the top level: ${layer.path}`);
    }
    merged = deepMerge(merged, interpolated);
  }

  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    throw new ConfigError(formatZodError(parsed.error), {
      hint: 'Fix the reported fields. Run `openagent config init` for a complete reference file.',
    });
  }

  const config = parsed.data;
  const envOverrides: CliOverrides = {};
  if (env.OPENAGENT_PROFILE) envOverrides.profile = env.OPENAGENT_PROFILE;
  if (env.OPENAGENT_PROVIDER) envOverrides.provider = env.OPENAGENT_PROVIDER;
  if (env.OPENAGENT_MODEL) envOverrides.model = env.OPENAGENT_MODEL;
  if (env.OPENAGENT_PERMISSION_MODE) {
    const mode = permissionModeSchema.safeParse(env.OPENAGENT_PERMISSION_MODE);
    if (!mode.success) {
      throw new ConfigError(`Invalid OPENAGENT_PERMISSION_MODE "${env.OPENAGENT_PERMISSION_MODE}".`, {
        hint: 'Use one of: default, acceptEdits, plan, bypass.',
      });
    }
    envOverrides.permissionMode = mode.data;
  }
  if (env.OPENAGENT_LOG_LEVEL) {
    const level = logLevelSchema.safeParse(env.OPENAGENT_LOG_LEVEL);
    if (!level.success) {
      throw new ConfigError(`Invalid OPENAGENT_LOG_LEVEL "${env.OPENAGENT_LOG_LEVEL}".`, {
        hint: 'Use one of: silent, error, warn, info, debug.',
      });
    }
    envOverrides.logLevel = level.data;
  }

  const overrides = mergeOverrides(envOverrides, options.cli ?? {});
  const requestedProfile = overrides.profile ?? config.defaultProfile;
  const permissionMode = resolvePermissionMode(config, overrides, requestedProfile);
  const profile = resolveProfile(config, requestedProfile, permissionMode);

  if (overrides.provider !== undefined && config.providers[overrides.provider] === undefined) {
    throw new ConfigError(`Unknown provider "${overrides.provider}".`, {
      hint: `Known providers: ${Object.keys(config.providers).join(', ') || '(none)'}.`,
    });
  }

  const providerId = overrides.provider ?? profile.providerId;
  const provider = config.providers[providerId];
  if (provider === undefined) {
    throw new ConfigError(`Unknown provider "${providerId}".`, {
      hint: `Known providers: ${Object.keys(config.providers).join(', ') || '(none)'}.`,
    });
  }

  const model = overrides.model
    ?? (overrides.provider !== undefined ? provider.defaultModel ?? profile.model : profile.model);
  if (!model || model.trim() === '') {
    throw new ConfigError(`No model selected for provider "${providerId}".`, {
      hint: 'Set profiles.<name>.model, pass --model, or set OPENAGENT_MODEL.',
    });
  }

  const resolved: ResolvedProfile = {
    ...profile,
    providerId,
    provider,
    model,
    temperature: overrides.temperature ?? profile.temperature,
    maxTokens: overrides.maxTokens ?? profile.maxTokens,
    maxSteps: overrides.maxSteps ?? profile.maxSteps,
    contextWindow: overrides.contextWindow ?? profile.contextWindow,
    permissionMode,
    systemPrompt: overrides.systemPrompt ?? profile.systemPrompt,
    displayName: `${profile.name} · ${provider.type} · ${model}`,
  };

  const autoApproveExtras = uniqueStrings(overrides.autoApprove ?? []);
  const disabledTools = uniqueStrings([
    ...config.tools.disabled,
    ...(overrides.disableTools ?? []),
  ]);

  return {
    config,
    profile: resolved,
    workspace: cwd,
    sources: layers.map((layer) => layer.path),
    overrides,
    disabledTools,
    mcpEnabled: overrides.disableMcp !== true,
    autoApproveExtras,
  };
}

export function resolvePermissionMode(
  config: OpenAgentConfig,
  overrides: CliOverrides,
  requestedProfile?: string,
): PermissionMode {
  const profileMode = requestedProfile !== undefined
    ? config.profiles[requestedProfile]?.permissionMode
    : undefined;
  const raw = overrides.permissionMode ?? profileMode ?? config.permissions.mode;
  const parsed = permissionModeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(`Invalid permission mode "${String(raw)}".`, {
      hint: 'Use one of: default, acceptEdits, plan, bypass.',
    });
  }
  return parsed.data;
}

export function resolveProfile(
  config: OpenAgentConfig,
  requestedName: string | undefined,
  permissionMode?: PermissionMode,
): ResolvedProfile {
  const name = requestedName ?? config.defaultProfile;
  const profile = config.profiles[name];
  if (profile === undefined) {
    throw new ConfigError(`Unknown profile "${name}".`, {
      hint: `Available profiles: ${Object.keys(config.profiles).join(', ')}.`,
    });
  }
  const provider = config.providers[profile.provider];
  if (provider === undefined) {
    throw new ConfigError(`Profile "${name}" references unknown provider "${profile.provider}".`);
  }

  return {
    name,
    displayName: `${name} · ${provider.type} · ${profile.model}`,
    providerId: profile.provider,
    provider,
    model: profile.model,
    temperature: profile.temperature,
    topP: profile.topP,
    maxTokens: profile.maxTokens,
    maxSteps: profile.maxSteps ?? config.agent.maxSteps,
    contextWindow: profile.contextWindow ?? config.agent.contextWindow,
    compactionThreshold: profile.compactionThreshold ?? config.agent.compaction.threshold,
    systemPrompt: profile.systemPrompt,
    toolsAllow: profile.tools.allow,
    toolsDeny: profile.tools.deny,
    permissionMode: permissionMode ?? profile.permissionMode ?? config.permissions.mode,
  };
}

/** Deep-merge plain objects; arrays and scalars are replaced by the override. */
export function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = cloneValue(base);
  for (const [key, value] of Object.entries(override)) {
    if (isUnsafeKey(key)) continue;
    if (value === undefined) continue;
    const existing = result[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      result[key] = deepMerge(existing, value);
    } else {
      result[key] = cloneValue(value);
    }
  }
  return result;
}

function mergeOverrides(envOverrides: CliOverrides, cli: CliOverrides): CliOverrides {
  const result: CliOverrides = { ...envOverrides };
  for (const [key, value] of Object.entries(cli)) {
    if (value === undefined) continue;
    // CLI arrays augment rather than replace the environment-derived list.
    if (key === 'autoApprove' || key === 'disableTools') {
      const values = Array.isArray(value)
        ? value.filter((item): item is string => typeof item === 'string')
        : [];
      if (key === 'autoApprove') {
        result.autoApprove = uniqueStrings([...(result.autoApprove ?? []), ...values]);
      } else {
        result.disableTools = uniqueStrings([...(result.disableTools ?? []), ...values]);
      }
    } else {
      assignOverride(result, key, value);
    }
  }

  if (result.logLevel !== undefined) {
    const parsed = logLevelSchema.safeParse(result.logLevel);
    if (!parsed.success) {
      throw new ConfigError(`Invalid log level "${result.logLevel}".`, {
        hint: 'Use one of: silent, error, warn, info, debug.',
      });
    }
    result.logLevel = parsed.data;
  }
  if (result.permissionMode !== undefined) {
    const parsed = permissionModeSchema.safeParse(result.permissionMode);
    if (!parsed.success) {
      throw new ConfigError(`Invalid permission mode "${result.permissionMode}".`, {
        hint: 'Use one of: default, acceptEdits, plan, bypass.',
      });
    }
    result.permissionMode = parsed.data;
  }
  return result;
}

function assignOverride(target: CliOverrides, key: string, value: unknown): void {
  switch (key) {
    case 'profile':
    case 'provider':
    case 'model':
    case 'systemPrompt':
      if (typeof value === 'string') target[key] = value;
      break;
    case 'temperature':
    case 'maxTokens':
    case 'maxSteps':
    case 'contextWindow':
      if (typeof value === 'number') target[key] = value;
      break;
    case 'disableMcp':
      if (typeof value === 'boolean') target.disableMcp = value;
      break;
    case 'permissionMode':
      if (typeof value === 'string') {
        const parsed = permissionModeSchema.safeParse(value);
        if (parsed.success) target.permissionMode = parsed.data;
      }
      break;
    case 'logLevel':
      if (typeof value === 'string') {
        const parsed = logLevelSchema.safeParse(value);
        if (parsed.success) target.logLevel = parsed.data;
      }
      break;
    case 'autoApprove':
    case 'disableTools':
      if (Array.isArray(value)) {
        target[key] = value.filter((item): item is string => typeof item === 'string');
      }
      break;
    default:
      break;
  }
}

/**
 * Expand `${NAME}` and `${NAME:-fallback}` in string values. `$${NAME}` is an
 * escape hatch for literal text (useful inside prompts).
 */
export function interpolateEnv(
  value: unknown,
  env: NodeJS.ProcessEnv,
  source = 'config',
): unknown {
  if (typeof value === 'string') return interpolateString(value, env, source);
  if (Array.isArray(value)) return value.map((item) => interpolateEnv(item, env, source));
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (isUnsafeKey(key)) continue;
      result[key] = interpolateEnv(child, env, source);
    }
    return result;
  }
  return value;
}

function interpolateString(value: string, env: NodeJS.ProcessEnv, source: string): string {
  const placeholder = '\u0000OPENAGENT_LITERAL_DOLLAR\u0000';
  const escaped = value.replace(/\$\$\{/g, `${placeholder}{`);
  const expanded = escaped.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, name: string, fallback?: string) => {
    const resolved = env[name];
    if (resolved !== undefined) return resolved;
    if (fallback !== undefined) return fallback;
    throw new ConfigError(`Missing environment variable "${name}" referenced in ${source}.`, {
      hint: `Set ${name}, provide a fallback like \${${name}:-value}, or escape the sequence with a double dollar sign.`,
    });
  });
  return expanded.split(placeholder).join('$');
}

export function formatZodError(error: z.ZodError): string {
  const lines = error.issues.map((issue) => {
    const location = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    return `  - ${location}: ${issue.message}`;
  });
  return `Invalid configuration:\n${lines.join('\n')}`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isUnsafeKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (isUnsafeKey(key)) continue;
      result[key] = cloneValue(child);
    }
    return result as T;
  }
  return value;
}

export function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim() !== ''))];
}

/** Serialize the default config for `openagent config init`. */
export function renderDefaultConfig(): string {
  const header = [
    '# openagent configuration',
    '#',
    '# Merge order (later wins):',
    '#   ~/.openagent/config.yaml  →  ./.openagent/config.yaml  →  ./.openagent.yaml  →  CLI flags',
    '#',
    '# Secrets: prefer apiKeyEnv over inline keys. ${VAR} and ${VAR:-default} are expanded.',
    '# Docs: see docs/configuration.md in the openagent repository.',
    '',
  ].join('\n');
  return `${header}${YAML.stringify(DEFAULT_CONFIG, { lineWidth: 100 })}`;
}

export function renderConfigYaml(config: OpenAgentConfig): string {
  return YAML.stringify(config, { lineWidth: 100 });
}

/** Write the complete default config, refusing to clobber an existing file. */
export async function writeDefaultConfig(targetPath: string, force = false): Promise<void> {
  if (!force && (await fileExists(targetPath))) {
    throw new ConfigError(`Refusing to overwrite existing config: ${targetPath}`, {
      hint: 'Pass --force to overwrite.',
    });
  }
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, renderDefaultConfig(), { encoding: 'utf8', mode: 0o600 });
}
