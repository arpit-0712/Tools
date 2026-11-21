import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionStore, type Session } from '../src/agent/session.js';
import { createLogger } from '../src/utils/logger.js';

const logger = createLogger('silent');

function usage(inputTokens: number, outputTokens: number, totalTokens: number) {
  return {
    inputTokens,
    inputTokenDetails: { noCacheTokens: inputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
    outputTokens,
    outputTokenDetails: { textTokens: outputTokens, reasoningTokens: 0 },
    totalTokens,
  };
}

describe('SessionStore and Session', () => {
  let directory: string;
  let store: SessionStore;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'openagent-sessions-'));
    store = new SessionStore({ directory, logger });
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function createSession(): Promise<Session> {
    return await store.create({
      cwd: directory,
      profile: 'local',
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
    });
  }

  it('persists messages and usage and reloads them', async () => {
    const session = await createSession();
    await session.appendMessage({ role: 'user', content: 'hello world' });
    await session.appendMessage({ role: 'assistant', content: 'hi' });
    await session.addUsage(usage(10, 5, 15));

    const loaded = await store.load(session.id);
    expect(loaded.messages).toHaveLength(2);
    expect(loaded.messages[0]).toEqual({ role: 'user', content: 'hello world' });
    expect(loaded.tokenUsage.inputTokens).toBe(10);
    expect(loaded.tokenUsage.outputTokens).toBe(5);
    expect(loaded.tokenUsage.totalTokens).toBe(15);
    expect(loaded.meta.title).toBe('hello world');
  });

  it('resetUsage plus replaceMessages clears persisted usage and history', async () => {
    const session = await createSession();
    await session.appendMessage({ role: 'user', content: 'first turn' });
    await session.addUsage(usage(100, 50, 150));

    await session.setTitle('New session');
    session.resetUsage();
    await session.replaceMessages([]);

    const reloaded = await store.load(session.id);
    expect(reloaded.messages).toHaveLength(0);
    expect(reloaded.tokenUsage.inputTokens).toBe(0);
    expect(reloaded.tokenUsage.outputTokens).toBe(0);
    expect(reloaded.tokenUsage.totalTokens).toBe(0);
    expect(reloaded.meta.title).toBe('New session');

    const raw = await readFile(session.filePath, 'utf8');
    expect(raw).not.toContain('"promptTokens":100');
  });

  it('lists sessions newest first and finds the latest for a workspace', async () => {
    const first = await createSession();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await createSession();

    const listed = await store.list();
    expect(listed.map((entry) => entry.id)).toEqual([second.id, first.id]);

    const latest = await store.latest(directory);
    expect(latest?.id).toBe(second.id);
  });

  it('deletes sessions and rejects traversal-shaped ids', async () => {
    const session = await createSession();
    await store.delete(session.id);
    await expect(store.load(session.id)).rejects.toThrow(/not found/i);
    await expect(store.load('../escape')).rejects.toThrow(/invalid session id/i);
  });

  it('tolerates a truncated final JSONL record', async () => {
    const session = await createSession();
    await session.appendMessage({ role: 'user', content: 'kept' });
    const { appendFile } = await import('node:fs/promises');
    await appendFile(session.filePath, '{"type":"message","ts":1,"message":');

    const loaded = await store.load(session.id);
    expect(loaded.messages).toHaveLength(1);
  });
});
