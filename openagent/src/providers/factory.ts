import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModelV4 } from '@ai-sdk/provider';
import type { OpenAgentConfig, ProviderConfig, ProviderType } from '../config/schema.js';
import { createOpenCodeLanguageModel, openCodeAuthorizationHeader } from './opencode.js';
import { MissingApiKeyError, ProviderError, toError } from '../utils/errors.js';

const DEFAULT_BASE_URLS: Partial<Record<ProviderType, string>> = {
  // Ollama exposes an OpenAI-compatible chat API in addition to /api/tags.
  ollama: 'http://localhost:11434/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  vllm: 'http://localhost:8000/v1',
  lmstudio: 'http://localhost:1234/v1',
  opencode: 'http://127.0.0.1:4096',
};

const DEFAULT_ENV_KEYS: Record<ProviderType, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  ollama: 'OLLAMA_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  vllm: 'OPENAI_API_KEY',
  lmstudio: 'OPENAI_API_KEY',
  'openai-compatible': 'OPENAI_API_KEY',
  // OpenCode V2 uses the server password (the same value the CLI reads).
  opencode: 'OPENCODE_PASSWORD',
};

const CLOUD_PROVIDERS: ReadonlySet<ProviderType> = new Set<ProviderType>([
  'openai',
  'anthropic',
  'google',
  'openrouter',
]);

export interface ResolvedModel {
  model: LanguageModelV4;
  providerId: string;
  providerType: ProviderType;
  modelId: string;
  displayName: string;
}

/** Build an AI SDK language model for the given provider/model pair. */
export function createLanguageModel(
  config: OpenAgentConfig,
  providerId: string,
  modelId: string,
): ResolvedModel {
  const provider = config.providers[providerId];
  if (provider === undefined) {
    throw new ProviderError(`Unknown provider "${providerId}".`, {
      hint: `Configure providers.${providerId} or choose one of: ${Object.keys(config.providers).join(', ')}.`,
    });
  }
  if (modelId.trim() === '') {
    throw new ProviderError(`No model id supplied for provider "${providerId}".`);
  }

  const apiKey = resolveApiKey(providerId, provider);
  const baseURL = resolveBaseURL(providerId, provider);
  const headers = resolveHeaders(provider, headersForProvider(provider.type, config));
  const fetchImpl = provider.timeoutMs === undefined ? undefined : fetchWithTimeout(provider.timeoutMs);

  let model: LanguageModelV4;
  try {
    switch (provider.type) {
      case 'anthropic': {
        const anthropic = createAnthropic({ apiKey, baseURL, headers, fetch: fetchImpl });
        model = anthropic(modelId);
        break;
      }
      case 'google': {
        const google = createGoogleGenerativeAI({ apiKey, baseURL, headers, fetch: fetchImpl });
        model = google(modelId);
        break;
      }
      case 'ollama':
      case 'openai':
      case 'openrouter':
      case 'vllm':
      case 'lmstudio':
      case 'openai-compatible': {
        const openai = createOpenAI({
          apiKey: apiKey ?? 'openagent-local',
          baseURL,
          headers,
          name: providerId,
          ...(provider.organization === undefined ? {} : { organization: provider.organization }),
          ...(provider.project === undefined ? {} : { project: provider.project }),
          ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
        });
        model = openai.chat(modelId);
        break;
      }
      case 'opencode': {
        if (baseURL === undefined) {
          throw new ProviderError(`OpenCode provider "${providerId}" has no base URL.`);
        }
        model = createOpenCodeLanguageModel({
          baseURL,
          modelId,
          providerId,
          headers,
          ...(apiKey === undefined ? {} : { apiKey }),
          ...(fetchImpl === undefined ? {} : { fetchImpl }),
        });
        break;
      }
      default: {
        const exhaustive: never = provider.type;
        throw new ProviderError(`Unsupported provider type: ${String(exhaustive)}`);
      }
    }
  } catch (error) {
    const reason = toError(error).message;
    throw new ProviderError(`Failed to initialize provider "${providerId}" (${provider.type}): ${reason}`, {
      cause: error,
    });
  }

  return {
    model,
    providerId,
    providerType: provider.type,
    modelId,
    displayName: `${providerId}/${modelId}`,
  };
}

export function resolveApiKey(providerId: string, provider: ProviderConfig): string | undefined {
  if (provider.apiKey !== undefined) return provider.apiKey;

  const envKey = provider.apiKeyEnv ?? DEFAULT_ENV_KEYS[provider.type];
  const fromEnv = process.env[envKey];
  if (fromEnv !== undefined && fromEnv.trim() !== '') return fromEnv;

  if (provider.apiKeyEnv !== undefined) {
    throw new MissingApiKeyError(
      `Provider "${providerId}" requires ${provider.apiKeyEnv}, but it is not set.`,
      { hint: `Export it: export ${provider.apiKeyEnv}=... — or switch profiles with --profile local.` },
    );
  }

  const requiresKey = provider.requiresApiKey ?? CLOUD_PROVIDERS.has(provider.type);
  if (requiresKey) {
    throw new MissingApiKeyError(
      `No API key found for provider "${providerId}" (${provider.type}).`,
      {
        hint: `Set ${envKey} or configure providers.${providerId}.apiKeyEnv. For local models use --profile local.`,
      },
    );
  }

  return undefined;
}

export function resolveBaseURL(providerId: string, provider: ProviderConfig): string | undefined {
  // OpenCode reports its actual port via `opencode service status`, so the
  // environment override must win over the built-in default.
  if (provider.type === 'opencode') {
    const fromEnv = process.env.OPENCODE_BASE_URL;
    if (fromEnv !== undefined && fromEnv.trim() !== '') return stripTrailingSlash(fromEnv.trim());
  }
  if (provider.baseURL !== undefined) return stripTrailingSlash(provider.baseURL);
  const fallback = DEFAULT_BASE_URLS[provider.type];
  if (fallback !== undefined) return fallback;
  if (provider.type === 'openai-compatible') {
    throw new ProviderError(`Provider "${providerId}" is openai-compatible but has no baseURL.`, {
      hint: `Set providers.${providerId}.baseURL to the /v1 endpoint of your server.`,
    });
  }
  return undefined;
}

function headersForProvider(type: ProviderType, config: OpenAgentConfig): Record<string, string> {
  if (type !== 'openrouter') return {};
  const configured = config.providers.openrouter?.headers ?? {};
  return {
    'HTTP-Referer': configured['HTTP-Referer'] ?? 'https://github.com/openagent/openagent',
    'X-Title': configured['X-Title'] ?? 'openagent',
  };
}

function resolveHeaders(provider: ProviderConfig, defaults: Record<string, string>): Record<string, string> {
  return { ...defaults, ...provider.headers };
}

function stripTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

/** Fetch wrapper that enforces the provider's per-request timeout. */
function fetchWithTimeout(timeoutMs: number): typeof fetch {
  return async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Provider request timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref();

    const upstreamSignal = init?.signal;
    const onAbort = (): void => {
      controller.abort(upstreamSignal?.reason ?? new Error('Request aborted.'));
    };
    if (upstreamSignal) {
      if (upstreamSignal.aborted) onAbort();
      else upstreamSignal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      return await fetch(input, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      upstreamSignal?.removeEventListener('abort', onAbort);
    }
  };
}

export interface ProviderModelList {
  providerId: string;
  type: ProviderType;
  models: string[];
  defaultModel: string | undefined;
  source: 'config' | 'remote';
  warning?: string;
}

/** List models configured for a provider, optionally querying its HTTP API. */
export async function listProviderModels(
  config: OpenAgentConfig,
  providerId: string,
  options: { remote?: boolean; timeoutMs?: number } = {},
): Promise<ProviderModelList> {
  const provider = config.providers[providerId];
  if (provider === undefined) {
    throw new ProviderError(`Unknown provider "${providerId}".`, {
      hint: `Known providers: ${Object.keys(config.providers).join(', ') || '(none)'}.`,
    });
  }

  const configured = dedupe([...(provider.models ?? []), ...(provider.defaultModel ? [provider.defaultModel] : [])]);
  if (options.remote !== true) {
    return {
      providerId,
      type: provider.type,
      models: configured,
      defaultModel: provider.defaultModel,
      source: 'config',
    };
  }

  try {
    const remoteModels = await fetchRemoteModels(providerId, provider, options.timeoutMs ?? 5_000);
    return {
      providerId,
      type: provider.type,
      models: remoteModels.length > 0 ? remoteModels : configured,
      defaultModel: provider.defaultModel,
      source: remoteModels.length > 0 ? 'remote' : 'config',
    };
  } catch (error) {
    return {
      providerId,
      type: provider.type,
      models: configured,
      defaultModel: provider.defaultModel,
      source: 'config',
      warning: toError(error).message,
    };
  }
}

async function fetchRemoteModels(
  providerId: string,
  provider: ProviderConfig,
  timeoutMs: number,
): Promise<string[]> {
  if (provider.type === 'anthropic' || provider.type === 'google') {
    // These providers intentionally rely on the curated static list: their
    // model-listing APIs differ and are not required for normal operation.
    return [];
  }

  const baseURL = resolveBaseURL(providerId, provider);
  const apiKey = resolveApiKey(providerId, provider);
  const headers: Record<string, string> = { ...provider.headers };
  if (apiKey !== undefined) {
    headers.authorization = provider.type === 'opencode'
      ? openCodeAuthorizationHeader(apiKey)
      : `Bearer ${apiKey}`;
  }

  const signal = AbortSignal.timeout(timeoutMs);
  if (provider.type === 'ollama') {
    const root = (baseURL ?? 'http://localhost:11434/v1').replace(/\/(api|v1)\/?$/, '');
    const response = await fetch(`${root}/api/tags`, { headers, signal });
    if (!response.ok) {
      throw new ProviderError(`Ollama returned HTTP ${response.status} while listing models.`);
    }
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.models)) return [];
    return payload.models
      .map((item) => (isRecord(item) && typeof item.name === 'string' ? item.name : undefined))
      .filter((item): item is string => item !== undefined);
  }

  if (provider.type === 'opencode') {
    if (baseURL === undefined) return [];
    const response = await fetch(`${stripTrailingSlash(baseURL)}/api/model`, { headers, signal });
    if (!response.ok) {
      throw new ProviderError(`OpenCode returned HTTP ${response.status} while listing models.`);
    }
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.data)) return [];
    return payload.data
      .map((item) => {
        if (!isRecord(item) || typeof item.modelID !== 'string') return undefined;
        const providerID = typeof item.providerID === 'string' ? item.providerID : 'opencode';
        return providerID === 'opencode' ? item.modelID : `${providerID}/${item.modelID}`;
      })
      .filter((item): item is string => item !== undefined)
      .sort((a, b) => a.localeCompare(b));
  }

  const endpoint = openAiModelsEndpoint(provider.type, baseURL);
  const response = await fetch(endpoint, { headers, signal });
  if (!response.ok) {
    throw new ProviderError(`Model listing failed with HTTP ${response.status} at ${endpoint}.`);
  }
  const payload: unknown = await response.json();
  if (!isRecord(payload) || !Array.isArray(payload.data)) return [];
  return payload.data
    .map((item) => (isRecord(item) && typeof item.id === 'string' ? item.id : undefined))
    .filter((item): item is string => item !== undefined)
    .sort((a, b) => a.localeCompare(b));
}

function openAiModelsEndpoint(type: ProviderType, baseURL: string | undefined): string {
  const root = baseURL ?? (type === 'openai' ? 'https://api.openai.com/v1' : 'http://localhost:8000/v1');
  return `${stripTrailingSlash(root)}/models`;
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim() !== ''))];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
