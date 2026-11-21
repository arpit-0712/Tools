import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';
import { toError } from '../utils/errors.js';

/** OpenCode V2 servers authenticate with the CLI password using HTTP Basic. */
export function openCodeAuthorizationHeader(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
}

export interface OpenCodeModelOptions {
  /** Base URL of the OpenCode server, e.g. http://127.0.0.1:4096. */
  baseURL: string;
  /** openagent model id. `default` lets OpenCode choose its configured model. */
  modelId: string;
  /** Display name of the openagent provider (used for error messages). */
  providerId: string;
  headers: Record<string, string>;
  /** OpenCode server password, from OPENCODE_PASSWORD or provider.apiKeyEnv. */
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

interface OpenCodeGenerateResponse {
  data?: { text?: unknown };
}

/**
 * Minimal AI SDK v7 language model (V4 provider spec) backed by OpenCode's stateless generation
 * endpoint. OpenCode owns provider routing and credentials; openagent sends a
 * flattened transcript and receives the generated text.
 *
 * The OpenCode HTTP API does not expose openagent's tool schemas, so this
 * adapter is text-only. It emits an explicit unsupported-tool warning instead
 * of silently pretending that tool calls were executed.
 */
export function createOpenCodeLanguageModel(options: OpenCodeModelOptions): LanguageModelV4 {
  const baseURL = options.baseURL.replace(/\/+$/, '');
  const modelRef = parseModelRef(options.modelId);
  const endpoint = `${baseURL}/api/experimental/generate/text`;

  const generate = async (callOptions: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> => {
    const body: Record<string, unknown> = { prompt: flattenPrompt(callOptions.prompt) };
    if (modelRef !== undefined) body.model = modelRef;

    const response = await request(endpoint, body, options, callOptions.abortSignal);
    const text = extractText(response);
    const usage = emptyUsage();

    return {
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
      warnings: [{
        type: 'unsupported',
        feature: 'tool calling',
        details: 'OpenCode generation through openagent is text-only; openagent tools are not forwarded to OpenCode.',
      }],
      request: { url: endpoint, body },
      response: { modelId: modelRef?.id },
    };
  };

  return {
    specificationVersion: 'v4',
    provider: options.providerId,
    modelId: options.modelId,
    supportedUrls: {},
    doGenerate: generate,
    doStream: async (callOptions) => {
      const result = await generate(callOptions);
      const text = result.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('');
      const id = `opencode-${Date.now().toString(36)}`;

      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: result.warnings });
          controller.enqueue({ type: 'text-start', id });
          if (text !== '') controller.enqueue({ type: 'text-delta', id, delta: text });
          controller.enqueue({ type: 'text-end', id });
          controller.enqueue({ type: 'finish', finishReason: result.finishReason, usage: result.usage });
          controller.close();
        },
      });

      return { stream, request: result.request };
    },
  };
}

async function request(
  endpoint: string,
  body: Record<string, unknown>,
  options: OpenCodeModelOptions,
  signal: AbortSignal | undefined,
): Promise<OpenCodeGenerateResponse> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...options.headers,
    ...(options.apiKey === undefined ? {} : { authorization: openCodeAuthorizationHeader(options.apiKey) }),
  };

  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    throw new Error(`Could not reach OpenCode at ${endpoint}: ${toError(error).message}`, { cause: error });
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 500).trim();
    throw new Error(
      `OpenCode generation failed with HTTP ${response.status}${detail === '' ? '' : `: ${detail}`}`,
    );
  }

  const payload: unknown = await response.json();
  if (!isRecord(payload) || !isRecord(payload.data)) {
    throw new Error('OpenCode returned an unexpected generate response.');
  }
  return payload as OpenCodeGenerateResponse;
}

function extractText(payload: OpenCodeGenerateResponse): string {
  const text = payload.data?.text;
  return typeof text === 'string' ? text : '';
}

function parseModelRef(modelId: string): { id: string; providerID: string } | undefined {
  const trimmed = modelId.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'default') return undefined;
  const slash = trimmed.indexOf('/');
  if (slash > 0 && slash < trimmed.length - 1) {
    return { providerID: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
  }
  return { providerID: 'opencode', id: trimmed };
}

function flattenPrompt(prompt: LanguageModelV4Prompt): string {
  const blocks: string[] = [];
  for (const message of prompt) {
    const content = renderContent(message.content);
    if (content !== '') blocks.push(`[${message.role}]\n${content}`);
  }
  return blocks.join('\n\n');
}

function renderContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if ((part.type === 'text' || part.type === 'reasoning') && typeof part.text === 'string') {
      parts.push(part.text);
    } else if (part.type === 'tool-call') {
      parts.push(`[tool-call ${safeString(part.toolName)}] ${safeJson(part.input)}`);
    } else if (part.type === 'tool-result') {
      parts.push(`[tool-result ${safeString(part.toolName)}] ${safeJson(part.output)}`);
    } else if (part.type === 'file' && typeof part.filename === 'string') {
      parts.push(`[file ${part.filename}]`);
    }
  }
  return parts.filter((part) => part !== '').join('\n');
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? value : 'unknown';
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function emptyUsage(): LanguageModelV4Usage {
  return {
    inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 0, text: 0, reasoning: 0 },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
