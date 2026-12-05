import { streamText, type FinishReason, type LanguageModel, type LanguageModelUsage, type ModelMessage, type ToolSet } from 'ai';
import type { LoadedConfig } from '../config/loader.js';
import { OpenAgentError, describeProviderFailure, isAbortError, toError } from '../utils/errors.js';
import type { Logger } from '../utils/logger.js';
import { estimateMessageTokens, estimateTokens } from '../utils/text.js';
import { addLanguageModelUsage, emptyLanguageModelUsage } from '../utils/usage.js';
import { compactConversation, estimateConversationTokens, type CompactionResult } from './context.js';
import type { Session } from './session.js';

export interface AgentStepInfo {
  step: number;
  finishReason: FinishReason;
  usage: LanguageModelUsage;
  toolCalls: string[];
  textPreview: string;
}

export interface AgentCompactionEvent {
  summarizedMessages: number;
  tokensBefore: number;
  tokensAfter: number;
  usedFallback: boolean;
}

export interface AgentEvents {
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onStepFinish?: (step: AgentStepInfo) => void;
  onProgress?: (progress: { step: number; total?: number; message: string }) => void;
  onUsage?: (runUsage: LanguageModelUsage, totalUsage: LanguageModelUsage) => void;
  onCompaction?: (event: AgentCompactionEvent) => void;
  onStatus?: (message: string) => void;
  onWarning?: (message: string) => void;
}

export interface AgentRunResult {
  text: string;
  allText: string;
  messages: ModelMessage[];
  usage: LanguageModelUsage;
  finishReason: FinishReason | 'aborted';
  steps: number;
  aborted: boolean;
  sessionId: string | undefined;
}

export interface AgentOptions {
  workspace: string;
  config: LoadedConfig['config'];
  profile: LoadedConfig['profile'];
  model: LanguageModel;
  /** Model used only for compaction summaries. Defaults to the active model. */
  compactionModel?: LanguageModel;
  tools: ToolSet;
  /** Static prompt, used when getSystemPrompt is absent. */
  systemPrompt?: string;
  /** Rebuild the prompt per turn (fresh git status and instruction files). */
  getSystemPrompt?: () => Promise<string>;
  session?: Session;
  logger: Logger;
}

/**
 * Multi-step ReAct loop built on streamText. It owns conversation history,
 * context compaction, retries, abort composition, and usage accounting.
 */
export class Agent {
  private readonly options: AgentOptions;
  private readonly logger: Logger;
  private history: ModelMessage[];
  private totalUsage: LanguageModelUsage;
  private lastSystemPrompt = '';

  constructor(options: AgentOptions) {
    this.options = options;
    this.logger = options.logger;
    this.history = options.session === undefined ? [] : [...options.session.messages];
    this.totalUsage = options.session?.tokenUsage ?? emptyLanguageModelUsage();
  }

  get messages(): readonly ModelMessage[] {
    return this.history;
  }

  get usage(): LanguageModelUsage {
    return this.totalUsage;
  }

  get sessionId(): string | undefined {
    return this.options.session?.id;
  }

  async send(input: string, events: AgentEvents = {}, externalSignal?: AbortSignal): Promise<AgentRunResult> {
    const prompt = input.trim();
    if (prompt === '') {
      throw new OpenAgentError('Prompt must not be empty.', { code: 'USAGE_ERROR', exitCode: 2 });
    }

    const userMessage: ModelMessage = { role: 'user', content: prompt };
    this.history.push(userMessage);
    if (this.options.session !== undefined) {
      await this.options.session.appendMessage(userMessage);
    }

    await this.maybeCompact(events, externalSignal, false);

    const maxRetries = this.options.config.agent.retry.maxRetries;
    let attempt = 0;
    let lastError: unknown;
    while (attempt <= maxRetries) {
      if (externalSignal?.aborted === true) {
        return this.abortedResult('', '');
      }
      const state: RunState = { emittedText: false, toolCalled: false };
      const wrapped = wrapEvents(events, state);
      try {
        return await this.streamOnce(wrapped, externalSignal, state);
      } catch (error) {
        lastError = error;
        if (isSignalAborted(externalSignal)) {
          return this.abortedResult('', '');
        }
        if (isAbortError(error)) {
          throw this.wrapProviderError(error);
        }
        if (attempt >= maxRetries || !isRetryable(error) || state.emittedText || state.toolCalled) {
          throw this.wrapProviderError(error);
        }
        attempt += 1;
        const delayMs = Math.min(
          this.options.config.agent.retry.maxDelayMs,
          this.options.config.agent.retry.initialDelayMs * 2 ** (attempt - 1),
        );
        events.onStatus?.(`Retrying after ${delayMs}ms (attempt ${attempt}/${maxRetries})…`);
        this.logger.warn(`Agent request failed; retrying in ${delayMs}ms: ${toError(error).message}`);
        try {
          await sleep(delayMs, externalSignal);
        } catch {
          return this.abortedResult('', '');
        }
      }
    }

    throw this.wrapProviderError(lastError);
  }

  private async streamOnce(
    events: AgentEvents,
    externalSignal: AbortSignal | undefined,
    state: RunState,
  ): Promise<AgentRunResult> {
    const system = await this.resolveSystemPrompt();
    this.lastSystemPrompt = system;

    const runController = new AbortController();
    const timeoutMs = this.options.config.agent.requestTimeoutMs;
    let timedOut = false;
    let failureLimitReached = false;
    let toolFailures = 0;

    const onExternalAbort = (): void => {
      runController.abort(externalSignal?.reason ?? new Error('Aborted by user.'));
    };
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) runController.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      runController.abort(new Error(`Agent request timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref();

    const hasTools = Object.keys(this.options.tools).length > 0;
    let stepNumber = 0;
    let streamedText = '';

    try {
      const result = streamText({
        model: this.options.model,
        system,
        messages: this.history,
        ...(hasTools ? { tools: this.options.tools, maxSteps: this.options.profile.maxSteps } : {}),
        maxRetries: 0,
        ...(this.options.profile.temperature === undefined ? {} : { temperature: this.options.profile.temperature }),
        ...(this.options.profile.topP === undefined ? {} : { topP: this.options.profile.topP }),
        ...(this.options.profile.maxTokens === undefined ? {} : { maxOutputTokens: this.options.profile.maxTokens }),
        abortSignal: runController.signal,
        onStepFinish: (step) => {
          stepNumber += 1;
          const failedResults = (step.toolResults as readonly unknown[])
            .filter((toolResult) => isRecord(toolResult) && isToolError(toolResult.result))
            .length;
          if (failedResults > 0) {
            toolFailures += failedResults;
            if (toolFailures >= this.options.config.agent.maxToolFailures) {
              failureLimitReached = true;
              runController.abort(
                new Error(`Stopped after ${toolFailures} failed tool calls (agent.maxToolFailures).`),
              );
            }
          }
          const info: AgentStepInfo = {
            step: stepNumber,
            finishReason: step.finishReason,
            usage: step.usage,
            toolCalls: step.toolCalls.map((call) => call.toolName),
            textPreview: step.text.slice(0, 240),
          };
          events.onStepFinish?.(info);
        },
      });

      for await (const part of result.fullStream) {
        switch (part.type) {
          case 'text-delta':
            streamedText += part.text;
            events.onTextDelta?.(part.text);
            break;
          case 'reasoning-delta':
            events.onReasoningDelta?.(part.text);
            break;
          case 'tool-call':
            state.toolCalled = true;
            break;
          case 'finish-step':
            break;
          case 'error':
            throw part.error;
          case 'finish':
            break;
          default:
            break;
        }
      }

      const [response, usage, finishReason] = await Promise.all([
        result.response,
        result.usage,
        result.finishReason,
      ]);
      const generated = normalizeResponseMessages(response.messages);
      for (const message of generated) {
        this.history.push(message);
        if (this.options.session !== undefined) {
          await this.options.session.appendMessage(message);
        }
      }
      await this.recordUsage(usage);
      events.onUsage?.(usage, this.totalUsage);

      const text = await Promise.resolve(result.text).catch(() => streamedText);
      return {
        text,
        allText: streamedText,
        messages: generated,
        usage,
        finishReason,
        steps: stepNumber,
        aborted: false,
        sessionId: this.sessionId,
      };
    } catch (error) {
      if (timedOut) {
        throw new OpenAgentError(`Agent request timed out after ${timeoutMs}ms.`, {
          code: 'PROVIDER_ERROR',
          cause: error,
          hint: 'Increase agent.requestTimeoutMs or use a faster model.',
        });
      }
      if (failureLimitReached) {
        throw new OpenAgentError(
          `Stopped after ${toolFailures} failed tool calls (agent.maxToolFailures).`,
          { code: 'TOOL_ERROR', cause: error, hint: 'Inspect the failing tool and try a narrower request.' },
        );
      }
      if (runController.signal.aborted) {
        if (streamedText.trim() !== '') {
          const partial: ModelMessage = { role: 'assistant', content: streamedText };
          this.history.push(partial);
          if (this.options.session !== undefined) await this.options.session.appendMessage(partial);
        }
        return this.abortedResult(streamedText, streamedText);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async resolveSystemPrompt(): Promise<string> {
    if (this.options.getSystemPrompt !== undefined) {
      try {
        return await this.options.getSystemPrompt();
      } catch (error) {
        this.logger.warn(`Failed to rebuild system prompt: ${toError(error).message}`);
        if (this.lastSystemPrompt !== '') return this.lastSystemPrompt;
      }
    }
    return this.options.systemPrompt ?? 'You are openagent, an agentic coding assistant.';
  }

  private async maybeCompact(
    events: AgentEvents,
    signal: AbortSignal | undefined,
    force: boolean,
  ): Promise<CompactionResult | undefined> {
    const config = this.options.config.agent.compaction;
    if (!config.enabled && !force) return undefined;

    const system = this.lastSystemPrompt !== '' ? this.lastSystemPrompt : await this.resolveSystemPrompt();
    this.lastSystemPrompt = system;
    const budget = Math.floor(this.options.profile.contextWindow * this.options.profile.compactionThreshold);
    const tokens = estimateConversationTokens(this.history, system);
    if (!force && tokens < budget) return undefined;
    if (this.history.length < Math.max(4, config.keepRecentMessages + 2)) return undefined;

    events.onStatus?.(`Compacting context (~${tokens.toLocaleString()} tokens)…`);
    const compactionModel = this.options.compactionModel ?? this.options.model;
    let compactionUsage: LanguageModelUsage | undefined;
    const result = await compactConversation({
      messages: this.history,
      model: compactionModel,
      config,
      keepRecentMessages: config.keepRecentMessages,
      maxSummaryTokens: config.maxSummaryTokens,
      ...(signal === undefined ? {} : { signal }),
      logger: this.logger,
      onUsage: (usage) => {
        compactionUsage = usage;
      },
    });
    if (compactionUsage !== undefined) {
      await this.recordUsage(compactionUsage);
    }

    if (!result.compacted) {
      events.onStatus?.('Context is large, but there is not enough history to compact yet.');
      return result;
    }

    this.history = result.messages;
    if (this.options.session !== undefined) {
      await this.options.session.replaceMessages(result.messages);
    }
    if (result.tokensAfter > this.options.profile.contextWindow * 0.98) {
      events.onWarning?.(
        `Context is still near the model window (~${result.tokensAfter.toLocaleString()} tokens). `
        + 'Start a new session or reduce the input size.',
      );
    }
    events.onCompaction?.({
      summarizedMessages: result.summarizedMessages,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
      usedFallback: result.usedFallback,
    });
    events.onStatus?.(
      `Compacted ${result.summarizedMessages} message(s): ~${result.tokensBefore.toLocaleString()} → `
      + `~${result.tokensAfter.toLocaleString()} tokens.`,
    );
    return result;
  }

  async compactNow(events: AgentEvents = {}, signal?: AbortSignal): Promise<CompactionResult | undefined> {
    return await this.maybeCompact(events, signal, true);
  }

  /** Start a fresh conversation while keeping the same agent/tools wiring. */
  async resetConversation(): Promise<void> {
    this.history.length = 0;
    this.totalUsage = emptyLanguageModelUsage();
    if (this.options.session !== undefined) {
      await this.options.session.setTitle('New session');
      this.options.session.resetUsage();
      await this.options.session.replaceMessages([]);
    }
  }

  private async recordUsage(usage: LanguageModelUsage): Promise<void> {
    this.totalUsage = addLanguageModelUsage(this.totalUsage, usage);
    if (this.options.session !== undefined) {
      await this.options.session.addUsage(usage);
    }
  }

  private abortedResult(text: string, allText: string): AgentRunResult {
    return {
      text,
      allText,
      messages: [],
      usage: emptyLanguageModelUsage(),
      finishReason: 'aborted',
      steps: 0,
      aborted: true,
      sessionId: this.sessionId,
    };
  }

  private wrapProviderError(error: unknown): OpenAgentError {
    if (error instanceof OpenAgentError) return error;
    const message = describeProviderFailure(error);
    return new OpenAgentError(`Model request failed (${this.options.profile.providerId}/${this.options.profile.model}): ${message}`, {
      code: 'PROVIDER_ERROR',
      cause: error,
      hint: 'Check provider credentials, baseURL, and model id. Run with --debug for details.',
    });
  }

  /** Approximate current context size; useful for the TUI header. */
  currentContextTokens(): number {
    const system = this.lastSystemPrompt;
    let total = estimateTokens(system);
    for (const message of this.history) total += estimateMessageTokens(message);
    return total;
  }
}

interface RunState {
  emittedText: boolean;
  toolCalled: boolean;
}

function wrapEvents(events: AgentEvents, state: RunState): AgentEvents {
  return {
    ...events,
    onTextDelta: (delta) => {
      state.emittedText = true;
      events.onTextDelta?.(delta);
    },
    onStepFinish: (step) => {
      if (step.toolCalls.length > 0) state.toolCalled = true;
      events.onStepFinish?.(step);
      // Emit progress after each step
      events.onProgress?.({
        step: step.step,
        total: step.toolCalls.length > 0 ? step.toolCalls.length : undefined,
        message: `Step ${step.step} completed`,
      });
    },
  };
}

function normalizeResponseMessages(messages: readonly unknown[]): ModelMessage[] {
  const result: ModelMessage[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    const role = message.role;
    if (role !== 'assistant' && role !== 'tool') continue;
    const content = message.content;
    if (role === 'assistant') {
      if (typeof content === 'string') {
        result.push({ role: 'assistant', content });
      } else if (Array.isArray(content)) {
        result.push({ role: 'assistant', content } as ModelMessage);
      }
    } else if (Array.isArray(content)) {
      result.push({ role: 'tool', content } as ModelMessage);
    }
  }
  return result;
}

function isToolError(result: unknown): boolean {
  if (typeof result === 'string') return result.startsWith('Error:');
  if (isRecord(result) && result.isError === true) return true;
  return false;
}

function isRetryable(error: unknown): boolean {
  const message = toError(error).message;
  const status = isRecord(error) && typeof error.statusCode === 'number' ? error.statusCode : undefined;
  if (status !== undefined && (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500)) {
    return true;
  }
  return /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|rate limit|overloaded|temporarily unavailable/i.test(message);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('Aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('Aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

export type { CompactionResult };
