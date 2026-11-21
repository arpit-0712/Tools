import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { LanguageModelUsage, ModelMessage } from 'ai';
import { SessionError, toError } from '../utils/errors.js';
import type { Logger } from '../utils/logger.js';
import { expandPath, fileExists } from '../utils/paths.js';
import { oneLine } from '../utils/text.js';
import {
  addLanguageModelUsage,
  emptyLanguageModelUsage,
  fromLegacyUsage,
  toLegacyUsage,
} from '../utils/usage.js';

const usageSchema = z
  .object({
    promptTokens: z.number().nonnegative(),
    completionTokens: z.number().nonnegative(),
    totalTokens: z.number().nonnegative(),
  })
  .strict();

const metaRecordSchema = z
  .object({
    type: z.literal('meta'),
    version: z.literal(1),
    id: z.string().min(1),
    createdAt: z.string().min(1),
    cwd: z.string().min(1),
    profile: z.string().min(1),
    provider: z.string().min(1),
    model: z.string().min(1),
    title: z.string(),
  })
  .strict();

const messageRecordSchema = z
  .object({
    type: z.literal('message'),
    ts: z.number(),
    message: z.unknown(),
  })
  .strict();

const usageRecordSchema = z
  .object({
    type: z.literal('usage'),
    ts: z.number(),
    usage: usageSchema,
  })
  .strict();

const titleRecordSchema = z
  .object({
    type: z.literal('title'),
    ts: z.number(),
    title: z.string().min(1),
  })
  .strict();

const compactRecordSchema = z
  .object({
    type: z.literal('compact'),
    ts: z.number(),
    messages: z.array(z.unknown()),
  })
  .strict();

const recordSchema = z.union([
  metaRecordSchema,
  messageRecordSchema,
  usageRecordSchema,
  titleRecordSchema,
  compactRecordSchema,
]);



export interface SessionMeta {
  version: 1;
  id: string;
  createdAt: string;
  cwd: string;
  profile: string;
  provider: string;
  model: string;
  title: string;
}

export interface SessionSummary extends SessionMeta {
  updatedAt: string;
  messageCount: number;
  bytes: number;
  path: string;
}

export interface CreateSessionOptions {
  cwd: string;
  profile: string;
  provider: string;
  model: string;
  title?: string;
}

export interface SessionStoreOptions {
  directory: string;
  logger: Logger;
  homeDir?: string;
}

/**
 * Append-only JSONL session store. Each line is independently valid, so a
 * crash can at worst lose the final record. Compaction rewrites the file
 * atomically instead of appending, keeping resume deterministic.
 */
export class SessionStore {
  readonly directory: string;
  private readonly logger: Logger;

  constructor(options: SessionStoreOptions) {
    this.directory = path.resolve(expandPath(options.directory, options.homeDir));
    this.logger = options.logger;
  }

  async ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
  }

  filePath(id: string): string {
    assertSessionId(id);
    return path.join(this.directory, `${id}.jsonl`);
  }

  async create(options: CreateSessionOptions): Promise<Session> {
    await this.ensureDirectory();
    const now = new Date();
    const id = generateSessionId(now);
    const meta: SessionMeta = {
      version: 1,
      id,
      createdAt: now.toISOString(),
      cwd: path.resolve(options.cwd),
      profile: options.profile,
      provider: options.provider,
      model: options.model,
      title: options.title ?? 'New session',
    };
    const filePath = this.filePath(id);
    await writeFile(filePath, `${JSON.stringify({ type: 'meta', ...meta })}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    return new Session({ meta, filePath, logger: this.logger });
  }

  async load(id: string): Promise<Session> {
    const filePath = this.filePath(id);
    if (!(await fileExists(filePath))) {
      throw new SessionError(`Session not found: ${id}`, {
        hint: 'Run `openagent sessions list` to see available session ids.',
      });
    }
    return await this.readSessionFile(filePath);
  }

  async loadPath(filePath: string): Promise<Session> {
    const absolute = path.resolve(expandPath(filePath));
    if (!(await fileExists(absolute))) {
      throw new SessionError(`Session file not found: ${absolute}`);
    }
    return await this.readSessionFile(absolute);
  }

  private async readSessionFile(filePath: string): Promise<Session> {
    let raw: string;
    try {
      const info = await stat(filePath);
      if (info.size > 100 * 1024 * 1024) {
        throw new SessionError(`Session file is too large to load safely: ${filePath}`);
      }
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if (error instanceof SessionError) throw error;
      throw new SessionError(`Could not read session file: ${filePath}`, { cause: error });
    }

    let meta: SessionMeta | undefined;
    let messages: ModelMessage[] = [];
    let usage = emptyLanguageModelUsage();
    let title: string | undefined;

    const lines = raw.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line === undefined || line.trim() === '') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (index === lines.length - 1 || line.trim() === '') continue;
        this.logger.warn(`Skipping malformed session record at ${filePath}:${index + 1}`);
        continue;
      }
      const record = recordSchema.safeParse(parsed);
      if (!record.success) {
        this.logger.warn(`Skipping invalid session record at ${filePath}:${index + 1}`);
        continue;
      }
      const value = record.data;
      switch (value.type) {
        case 'meta':
          meta = {
            version: 1,
            id: value.id,
            createdAt: value.createdAt,
            cwd: value.cwd,
            profile: value.profile,
            provider: value.provider,
            model: value.model,
            title: value.title,
          };
          break;
        case 'message':
          if (isModelMessage(value.message)) {
            messages.push(value.message);
          } else {
            this.logger.warn(`Skipping invalid message in ${filePath}:${index + 1}`);
          }
          break;
        case 'usage':
          usage = addLanguageModelUsage(usage, fromLegacyUsage(value.usage));
          break;
        case 'title':
          title = value.title;
          break;
        case 'compact': {
          const compacted: ModelMessage[] = [];
          for (const item of value.messages) {
            if (isModelMessage(item)) compacted.push(item);
          }
          messages = compacted;
          break;
        }
      }
    }

    if (meta === undefined) {
      throw new SessionError(`Session file has no metadata record: ${filePath}`);
    }
    if (title !== undefined) meta.title = title;

    return new Session({ meta, filePath, logger: this.logger, initialMessages: messages, initialUsage: usage });
  }

  async list(): Promise<SessionSummary[]> {
    if (!(await fileExists(this.directory))) return [];
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch (error) {
      throw new SessionError(`Could not read sessions directory: ${this.directory}`, { cause: error });
    }

    const summaries = await Promise.all(
      entries
        .filter((entry) => entry.endsWith('.jsonl'))
        .map(async (entry): Promise<SessionSummary | undefined> => {
          const filePath = path.join(this.directory, entry);
          try {
            const session = await this.readSessionFile(filePath);
            const info = await stat(filePath);
            return {
              ...session.meta,
              updatedAt: info.mtime.toISOString(),
              messageCount: session.messages.length,
              bytes: info.size,
              path: filePath,
            };
          } catch (error) {
            this.logger.warn(`Skipping unreadable session ${entry}: ${toError(error).message}`);
            return undefined;
          }
        }),
    );

    return summaries
      .filter((item): item is SessionSummary => item !== undefined)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async latest(cwd?: string): Promise<SessionSummary | undefined> {
    const sessions = await this.list();
    if (cwd === undefined) return sessions[0];
    const resolved = path.resolve(cwd);
    return sessions.find((session) => path.resolve(session.cwd) === resolved);
  }

  async delete(id: string): Promise<void> {
    const filePath = this.filePath(id);
    if (!(await fileExists(filePath))) {
      throw new SessionError(`Session not found: ${id}`);
    }
    await rm(filePath, { force: false });
  }
}

export interface SessionOptions {
  meta: SessionMeta;
  filePath: string;
  logger: Logger;
  initialMessages?: ModelMessage[];
  initialUsage?: LanguageModelUsage;
}

export class Session {
  readonly meta: SessionMeta;
  readonly filePath: string;
  readonly messages: ModelMessage[];
  private readonly logger: Logger;
  private usage: LanguageModelUsage;

  constructor(options: SessionOptions) {
    this.meta = options.meta;
    this.filePath = options.filePath;
    this.logger = options.logger;
    this.messages = [...(options.initialMessages ?? [])];
    this.usage = options.initialUsage ?? emptyLanguageModelUsage();
  }

  get id(): string {
    return this.meta.id;
  }

  get tokenUsage(): LanguageModelUsage {
    return this.usage;
  }

  async appendMessage(message: ModelMessage): Promise<void> {
    this.messages.push(message);
    if (this.meta.title === 'New session' && message.role === 'user') {
      const title = deriveTitle(message);
      if (title !== '') {
        this.meta.title = title;
        await this.appendRecord({ type: 'title', ts: Date.now(), title });
      }
    }
    await this.appendRecord({ type: 'message', ts: Date.now(), message });
  }

  async appendMessages(messages: readonly ModelMessage[]): Promise<void> {
    for (const message of messages) {
      await this.appendMessage(message);
    }
  }

  async addUsage(usage: LanguageModelUsage): Promise<void> {
    this.usage = addLanguageModelUsage(this.usage, usage);
    await this.appendRecord({ type: 'usage', ts: Date.now(), usage: toLegacyUsage(usage) });
  }

  /**
   * Reset the accumulated usage counters. Call `replaceMessages` afterwards to
   * persist the cleared state (the read path sums usage records, so a reset is
   * only durable once the file is rewritten).
   */
  resetUsage(): void {
    this.usage = emptyLanguageModelUsage();
  }

  async setTitle(title: string): Promise<void> {
    const trimmed = title.trim();
    if (trimmed === '') return;
    this.meta.title = trimmed.slice(0, 200);
    await this.appendRecord({ type: 'title', ts: Date.now(), title: this.meta.title });
  }

  /** Persist a compacted history by atomically replacing the JSONL file. */
  async replaceMessages(messages: readonly ModelMessage[]): Promise<void> {
    this.messages.length = 0;
    this.messages.push(...messages);
    const lines: string[] = [
      JSON.stringify({ type: 'meta', ...this.meta }),
      ...messages.map((message) => JSON.stringify({ type: 'message', ts: Date.now(), message })),
      JSON.stringify({ type: 'usage', ts: Date.now(), usage: toLegacyUsage(this.usage) }),
      JSON.stringify({ type: 'title', ts: Date.now(), title: this.meta.title }),
    ];
    const temporary = `${this.filePath}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, this.filePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw new SessionError(`Could not rewrite session ${this.id}: ${toError(error).message}`, { cause: error });
    }
  }

  private async appendRecord(record: unknown): Promise<void> {
    try {
      await appendFile(this.filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      // Session persistence should not take down an in-flight turn.
      this.logger.warn(`Failed to persist session ${this.id}: ${toError(error).message}`);
    }
  }
}

function generateSessionId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const random = randomBytes(3).toString('hex');
  return `${stamp}-${random}`;
}

function assertSessionId(id: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new SessionError(`Invalid session id: ${id}`, {
      hint: 'Session ids contain only letters, digits, "-" and "_".',
    });
  }
}

function deriveTitle(message: ModelMessage): string {
  if (message.role !== 'user') return '';
  if (typeof message.content === 'string') return oneLine(message.content, 70);
  const parts: string[] = [];
  for (const part of message.content) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text);
    }
  }
  return oneLine(parts.join(' '), 70);
}

/** Structural validation; resumes tolerate older/extra part shapes. */
export function isModelMessage(value: unknown): value is ModelMessage {
  if (!isRecord(value)) return false;
  const role = value.role;
  if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') return false;
  const content = value.content;
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  if (role === 'tool') {
    return content.every((part) => isRecord(part) && typeof part.type === 'string');
  }
  return content.every((part) => isRecord(part) && typeof part.type === 'string');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
