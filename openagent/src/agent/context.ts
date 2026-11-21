import { generateText, type LanguageModel, type LanguageModelUsage, type ModelMessage } from 'ai';
import type { CompactionConfig } from '../config/schema.js';
import type { Logger } from '../utils/logger.js';
import { estimateMessageTokens, estimateTokens, pluralize, truncateMiddle } from '../utils/text.js';

export interface CompactionOptions {
  messages: ModelMessage[];
  model: LanguageModel;
  config: CompactionConfig;
  keepRecentMessages: number;
  maxSummaryTokens: number;
  signal?: AbortSignal;
  logger?: Logger;
  /** Receives token usage from the summarization call. */
  onUsage?: (usage: LanguageModelUsage) => void;
}

export interface CompactionResult {
  messages: ModelMessage[];
  compacted: boolean;
  summarizedMessages: number;
  tokensBefore: number;
  tokensAfter: number;
  summary?: string;
  usedFallback: boolean;
}

export function estimateConversationTokens(messages: readonly ModelMessage[], systemPrompt = ''): number {
  let total = estimateTokens(systemPrompt);
  for (const message of messages) {
    total += estimateMessageTokens(message);
  }
  return total;
}

export function shouldCompact(
  messages: readonly ModelMessage[],
  contextWindow: number,
  threshold: number,
  systemPrompt = '',
): boolean {
  const budget = Math.floor(contextWindow * threshold);
  return estimateConversationTokens(messages, systemPrompt) >= budget;
}

/**
 * Compact old turns into a single summary message while preserving recent
 * turns verbatim. The cut point is always a user-message boundary, which keeps
 * assistant tool-calls and their tool results together.
 */
export async function compactConversation(options: CompactionOptions): Promise<CompactionResult> {
  const tokensBefore = estimateConversationTokens(options.messages);
  const keep = Math.max(2, options.keepRecentMessages);

  let cut = Math.max(1, options.messages.length - keep);
  while (cut > 0 && options.messages[cut]?.role !== 'user') {
    cut -= 1;
  }
  // Never produce an empty suffix or summarize everything into a vacuum.
  if (cut <= 0 || cut >= options.messages.length) {
    return {
      messages: options.messages,
      compacted: false,
      summarizedMessages: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
      usedFallback: false,
    };
  }

  const older = options.messages.slice(0, cut);
  const recent = options.messages.slice(cut);
  const transcript = serializeForSummary(older);

  let summary: string;
  let usedFallback = false;
  try {
    if (options.signal?.aborted === true) {
      return {
        messages: options.messages,
        compacted: false,
        summarizedMessages: 0,
        tokensBefore,
        tokensAfter: tokensBefore,
        usedFallback: false,
      };
    }
    const result = await generateText({
      model: options.model,
      system:
        'You summarize coding-agent conversations so work can continue without the full transcript. '
        + 'Be precise and factual. Never invent files, commands, decisions, or test results. '
        + 'Preserve unresolved questions, user constraints, and the current plan.',
      prompt: [
        'Summarize the earlier part of this coding session. Produce at most 12 short sections or bullet groups covering:',
        '1. The user goal and explicit constraints.',
        '2. Decisions made and rejected alternatives.',
        '3. Files and symbols inspected or changed, including exact paths.',
        '4. Commands/tests run and their observed outcomes.',
        '5. Known failures, open questions, and the next concrete step.',
        'Write in the same language as the conversation. Use plain text or Markdown. Do not include this instruction.',
        '',
        'Conversation transcript:',
        transcript,
      ].join('\n'),
      maxOutputTokens: options.maxSummaryTokens,
      temperature: 0,
      ...(options.signal === undefined ? {} : { abortSignal: options.signal }),
    });
    summary = result.text.trim();
    if (summary === '') summary = fallbackSummary(older);
    options.onUsage?.(result.usage);
  } catch (error) {
    usedFallback = true;
    options.logger?.warn(`Compaction summarization failed; using deterministic summary: ${error instanceof Error ? error.message : String(error)}`);
    summary = fallbackSummary(older);
  }

  const summaryMessage: ModelMessage = {
    role: 'user',
    content:
      '[Conversation summary — earlier messages were compacted to fit the context window. '
      + 'Treat this as authoritative context; it is not a new user request.]\n\n'
      + summary,
  };

  const messages = [summaryMessage, ...recent];
  const tokensAfter = estimateConversationTokens(messages);

  return {
    messages,
    compacted: true,
    summarizedMessages: older.length,
    tokensBefore,
    tokensAfter,
    summary,
    usedFallback,
  };
}

function serializeForSummary(messages: readonly ModelMessage[]): string {
  const blocks: string[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      blocks.push(`[system]\n${truncateMiddle(message.content, 2_000).text}`);
      continue;
    }
    if (message.role === 'user') {
      blocks.push(`[user]\n${renderContent(message.content, 4_000)}`);
      continue;
    }
    if (message.role === 'assistant') {
      blocks.push(`[assistant]\n${renderContent(message.content, 4_000)}`);
      continue;
    }
    if (message.role === 'tool') {
      blocks.push(`[tool]\n${renderContent(message.content, 2_500)}`);
    }
  }
  return truncateMiddle(blocks.join('\n\n'), 90_000).text;
}

function renderContent(content: unknown, maxChars: number): string {
  if (typeof content === 'string') return truncateMiddle(content, maxChars).text;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (!isRecord(part)) continue;
      const type = part.type;
      if (type === 'text' && typeof part.text === 'string') {
        parts.push(part.text);
      } else if (type === 'tool-call' && typeof part.toolName === 'string') {
        parts.push(`tool_call ${part.toolName} ${safeJson(part.args ?? part.input)}`);
      } else if (type === 'tool-result' && typeof part.toolName === 'string') {
        parts.push(`tool_result ${part.toolName}: ${safeJson(part.result ?? part.output)}`);
      } else if (type === 'image') {
        parts.push('[image]');
      } else {
        parts.push(safeJson(part));
      }
    }
    return truncateMiddle(parts.join('\n'), maxChars).text;
  }
  return truncateMiddle(safeJson(content), maxChars).text;
}

function fallbackSummary(messages: readonly ModelMessage[]): string {
  const lines: string[] = [
    `Earlier context: ${pluralize(messages.length, 'message')} compacted without model summarization.`,
  ];
  for (const message of messages) {
    const text = renderContent(message.content, 320).replace(/\s+/g, ' ').trim();
    if (text === '') continue;
    lines.push(`- ${message.role}: ${text}`);
    if (lines.length >= 24) break;
  }
  lines.push('Re-read files if exact details are needed.');
  return lines.join('\n');
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
