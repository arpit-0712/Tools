import type { LanguageModelV4CallOptions } from '@ai-sdk/provider';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema, type ConfigInput } from '../src/config/schema.js';
import {
  createLanguageModel,
  resolveApiKey,
  resolveBaseURL,
} from '../src/providers/factory.js';
import { createOpenCodeLanguageModel } from '../src/providers/opencode.js';
import { MissingApiKeyError, ProviderError } from '../src/utils/errors.js';

function buildConfig(): ReturnType<typeof configSchema.parse> {
  return configSchema.parse({
    version: 1,
    defaultProfile: 'default',
    providers: {
      anthropic: {
        type: 'anthropic',
        apiKey: 'test-key',
        defaultModel: 'claude-sonnet-4-5',
        models: ['claude-sonnet-4-5'],
      },
      local: {
        type: 'ollama',
        defaultModel: 'qwen2.5-coder:7b',
        models: ['qwen2.5-coder:7b'],
      },
      gateway: {
        type: 'openai-compatible',
        baseURL: 'http://127.0.0.1:9999/v1/',
        apiKey: 'gateway-key',
        defaultModel: 'local-model',
        models: ['local-model'],
      },
      nokey: {
        type: 'openai',
        defaultModel: 'gpt-5',
        models: ['gpt-5'],
      },
      envkey: {
        type: 'anthropic',
        apiKeyEnv: 'OPENAGENT_TEST_MISSING_KEY',
        defaultModel: 'claude-sonnet-4-5',
      },
      opencode: {
        type: 'opencode',
        baseURL: 'http://127.0.0.1:4096',
        requiresApiKey: false,
        defaultModel: 'default',
        models: ['default', 'big-pickle'],
      },
    },
    profiles: {
      default: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      local: { provider: 'local', model: 'qwen2.5-coder:7b' },
    },
  } as ConfigInput);
}

describe('provider factory', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('constructs every configured provider type', () => {
    const config = buildConfig();

    const anthropic = createLanguageModel(config, 'anthropic', 'claude-sonnet-4-5');
    expect(anthropic.providerType).toBe('anthropic');
    expect(anthropic.displayName).toBe('anthropic/claude-sonnet-4-5');
    expect(anthropic.model.specificationVersion).toBe('v4');

    const ollama = createLanguageModel(config, 'local', 'qwen2.5-coder:7b');
    expect(ollama.providerType).toBe('ollama');

    const gateway = createLanguageModel(config, 'gateway', 'local-model');
    expect(gateway.providerType).toBe('openai-compatible');

    const opencode = createLanguageModel(config, 'opencode', 'big-pickle');
    expect(opencode.providerType).toBe('opencode');
    expect(opencode.model.specificationVersion).toBe('v4');
  });

  it('resolves and normalizes base URLs', () => {
    const config = buildConfig();
    expect(resolveBaseURL('gateway', config.providers.gateway!)).toBe('http://127.0.0.1:9999/v1');
    expect(resolveBaseURL('local', config.providers.local!)).toBe('http://localhost:11434/v1');
    expect(resolveBaseURL('opencode', config.providers.opencode!)).toBe('http://127.0.0.1:4096');
    expect(() => resolveBaseURL('broken', { ...config.providers.gateway!, baseURL: undefined }))
      .toThrow(ProviderError);
  });

  it('lets OpenCode follow the running service URL and password', () => {
    const config = buildConfig();
    vi.stubEnv('OPENCODE_BASE_URL', 'http://127.0.0.1:49374/');
    vi.stubEnv('OPENCODE_PASSWORD', 'service-password');

    expect(resolveBaseURL('opencode', config.providers.opencode!)).toBe('http://127.0.0.1:49374');
    expect(resolveApiKey('opencode', config.providers.opencode!)).toBe('service-password');
  });

  it('requires keys for cloud providers but not for local ones', () => {
    const config = buildConfig();
    vi.stubEnv('OPENAI_API_KEY', '');

    expect(resolveApiKey('local', config.providers.local!)).toBeUndefined();
    expect(() => resolveApiKey('nokey', config.providers.nokey!)).toThrow(MissingApiKeyError);
    expect(() => resolveApiKey('nokey', config.providers.nokey!)).toThrow(/No API key found/);
  });

  it('reports the exact missing environment variable', () => {
    const config = buildConfig();
    vi.stubEnv('OPENAGENT_TEST_MISSING_KEY', '');

    expect(() => createLanguageModel(config, 'envkey', 'claude-sonnet-4-5'))
      .toThrow(/OPENAGENT_TEST_MISSING_KEY/);
  });

  it('rejects unknown providers and empty model ids', () => {
    const config = buildConfig();
    expect(() => createLanguageModel(config, 'missing', 'model')).toThrow(/Unknown provider/);
    expect(() => createLanguageModel(config, 'anthropic', '   ')).toThrow(/No model id/);
  });

  it('routes OpenCode generation through the OpenCode API', async () => {
    const requests: Array<{ url: string; body: unknown; headers: unknown }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as unknown,
        headers: init?.headers,
      });
      return new Response(JSON.stringify({ data: { text: 'from opencode' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const model = createOpenCodeLanguageModel({
      baseURL: 'http://127.0.0.1:4096/',
      modelId: 'opencode/big-pickle',
      providerId: 'opencode',
      headers: {},
      apiKey: 'test-password',
      fetchImpl,
    });

    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    } as LanguageModelV4CallOptions);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('http://127.0.0.1:4096/api/experimental/generate/text');
    expect(requests[0]?.body).toEqual({
      prompt: '[user]\nhello',
      model: { providerID: 'opencode', id: 'big-pickle' },
    });
    expect(requests[0]?.headers).toMatchObject({
      authorization: `Basic ${Buffer.from('opencode:test-password').toString('base64')}`,
    });
    expect(result.content).toEqual([{ type: 'text', text: 'from opencode' }]);
  });
});
