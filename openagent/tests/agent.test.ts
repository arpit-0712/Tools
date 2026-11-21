import type { LanguageModelV4, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent/loop.js';
import { SessionStore, type Session } from '../src/agent/session.js';
import { resolveProfile } from '../src/config/loader.js';
import { configSchema, type ConfigInput } from '../src/config/schema.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { createLogger } from '../src/utils/logger.js';

const logger = createLogger('silent');

function usage(inputTokens: number, outputTokens: number) {
  return {
    inputTokens: {
      total: inputTokens,
      noCache: inputTokens,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: {
      total: outputTokens,
      text: outputTokens,
      reasoning: 0,
    },
  };
}

function streamModel(parts: LanguageModelV4StreamPart[]): LanguageModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock-model',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('doGenerate is not used by the streaming agent loop.');
    },
    async doStream() {
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  };
}

function textModel(text: string): LanguageModelV4 {
  return streamModel([
    { type: 'stream-start', warnings: [] },
    { type: 'reasoning-start', id: 'reasoning-1' },
    { type: 'reasoning-delta', id: 'reasoning-1', delta: 'thinking briefly' },
    { type: 'reasoning-end', id: 'reasoning-1' },
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta: text },
    { type: 'text-end', id: 'text-1' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: usage(10, 3) },
  ]);
}

function buildAgent(model: LanguageModelV4, session?: Session): Agent {
  const config = configSchema.parse(DEFAULT_CONFIG as ConfigInput);
  return new Agent({
    workspace: os.tmpdir(),
    config,
    profile: resolveProfile(config, 'local'),
    model,
    tools: {},
    systemPrompt: 'Test system prompt.',
    ...(session === undefined ? {} : { session }),
    logger,
  });
}

describe('Agent streaming loop', () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
      directory = undefined;
    }
  });

  it('streams text and reasoning, then reports usage and a stop finish reason', async () => {
    const deltas: string[] = [];
    const reasoning: string[] = [];
    const agent = buildAgent(textModel('hello world'));

    const result = await agent.send('hi', {
      onTextDelta: (delta) => deltas.push(delta),
      onReasoningDelta: (delta) => reasoning.push(delta),
    });

    expect(deltas.join('')).toBe('hello world');
    expect(reasoning.join('')).toBe('thinking briefly');
    expect(result.text).toBe('hello world');
    expect(result.finishReason).toBe('stop');
    expect(result.steps).toBe(1);
    expect(result.usage.inputTokens).toBe(10);
    expect(result.usage.outputTokens).toBe(3);
    expect(result.aborted).toBe(false);
    expect(agent.messages.at(-1)).toMatchObject({ role: 'assistant' });
  });

  it('returns an aborted result without calling the model when the signal is already aborted', async () => {
    const agent = buildAgent(textModel('should not appear'));
    const controller = new AbortController();
    controller.abort();

    const result = await agent.send('hi', {}, controller.signal);

    expect(result.aborted).toBe(true);
    expect(result.finishReason).toBe('aborted');
    expect(result.text).toBe('');
  });

  it('persists the user and assistant messages to a session', async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'openagent-agent-'));
    const store = new SessionStore({ directory, logger });
    const session = await store.create({
      cwd: directory,
      profile: 'local',
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
    });

    const agent = buildAgent(textModel('persisted answer'), session);
    await agent.send('remember this');

    const reloaded = await store.load(session.id);
    expect(reloaded.messages).toHaveLength(2);
    expect(reloaded.messages[0]).toEqual({ role: 'user', content: 'remember this' });
    expect(JSON.stringify(reloaded.messages[1])).toContain('persisted answer');
    expect(reloaded.tokenUsage.inputTokens).toBe(10);
    expect(agent.usage.totalTokens).toBe(13);
  });
});
