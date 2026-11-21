import type { LanguageModelUsage } from 'ai';

/**
 * Token counts in the legacy shape used by openagent's persisted sessions and
 * headless JSON output. Keeping this adapter local lets the internals move to
 * the AI SDK v7 usage shape without changing the public contract.
 */
export interface LegacyTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export function emptyLanguageModelUsage(): LanguageModelUsage {
  return {
    inputTokens: 0,
    inputTokenDetails: {
      noCacheTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    outputTokens: 0,
    outputTokenDetails: {
      textTokens: 0,
      reasoningTokens: 0,
    },
    totalTokens: 0,
  };
}

export function addLanguageModelUsage(
  a: LanguageModelUsage,
  b: LanguageModelUsage,
): LanguageModelUsage {
  const inputTokens = (a.inputTokens ?? 0) + (b.inputTokens ?? 0);
  const outputTokens = (a.outputTokens ?? 0) + (b.outputTokens ?? 0);
  const totalTokens = (a.totalTokens ?? 0) + (b.totalTokens ?? 0);

  return {
    inputTokens,
    inputTokenDetails: {
      noCacheTokens: (a.inputTokenDetails?.noCacheTokens ?? 0) + (b.inputTokenDetails?.noCacheTokens ?? 0),
      cacheReadTokens: (a.inputTokenDetails?.cacheReadTokens ?? 0) + (b.inputTokenDetails?.cacheReadTokens ?? 0),
      cacheWriteTokens: (a.inputTokenDetails?.cacheWriteTokens ?? 0) + (b.inputTokenDetails?.cacheWriteTokens ?? 0),
    },
    outputTokens,
    outputTokenDetails: {
      textTokens: (a.outputTokenDetails?.textTokens ?? 0) + (b.outputTokenDetails?.textTokens ?? 0),
      reasoningTokens: (a.outputTokenDetails?.reasoningTokens ?? 0) + (b.outputTokenDetails?.reasoningTokens ?? 0),
    },
    totalTokens: totalTokens || inputTokens + outputTokens,
  };
}

export function fromLegacyUsage(usage: LegacyTokenUsage): LanguageModelUsage {
  const result = emptyLanguageModelUsage();
  result.inputTokens = usage.promptTokens;
  result.inputTokenDetails.noCacheTokens = usage.promptTokens;
  result.outputTokens = usage.completionTokens;
  result.outputTokenDetails.textTokens = usage.completionTokens;
  result.totalTokens = usage.totalTokens;
  return result;
}

export function toLegacyUsage(usage: LanguageModelUsage): LegacyTokenUsage {
  const promptTokens = Math.max(0, usage.inputTokens ?? 0);
  const completionTokens = Math.max(0, usage.outputTokens ?? 0);
  const totalTokens = Math.max(0, usage.totalTokens ?? promptTokens + completionTokens);
  return { promptTokens, completionTokens, totalTokens };
}
