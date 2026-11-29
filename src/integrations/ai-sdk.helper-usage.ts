import type { LanguageModelUsage } from "ai";

const formatTokenCount = (tokens: number | undefined, details: readonly string[]): string => {
  const tokenCount = tokens === undefined ? "n/a" : String(tokens);

  return `${tokenCount}${details.length > 0 ? ` (${details.join(", ")})` : ""}`;
};

// Keep a count unknown only when every step left it unknown:
const addTokens = (total: number | undefined, tokens: number | undefined) => total === undefined && tokens === undefined ? undefined : (total ?? 0) + (tokens ?? 0);

export const aiUsage = {
  /** Add the usage of several steps */
  sum: (usages: readonly LanguageModelUsage[]): LanguageModelUsage => {
    const total: LanguageModelUsage = {
      inputTokens: undefined,
      inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
      outputTokens: undefined,
      outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
      totalTokens: undefined,
    };

    for (const usage of usages) {
      total.inputTokens = addTokens(total.inputTokens, usage.inputTokens);
      total.inputTokenDetails.noCacheTokens = addTokens(total.inputTokenDetails.noCacheTokens, usage.inputTokenDetails.noCacheTokens);
      total.inputTokenDetails.cacheReadTokens = addTokens(total.inputTokenDetails.cacheReadTokens, usage.inputTokenDetails.cacheReadTokens);
      total.inputTokenDetails.cacheWriteTokens = addTokens(total.inputTokenDetails.cacheWriteTokens, usage.inputTokenDetails.cacheWriteTokens);
      total.outputTokens = addTokens(total.outputTokens, usage.outputTokens);
      total.outputTokenDetails.textTokens = addTokens(total.outputTokenDetails.textTokens, usage.outputTokenDetails.textTokens);
      total.outputTokenDetails.reasoningTokens = addTokens(total.outputTokenDetails.reasoningTokens, usage.outputTokenDetails.reasoningTokens);
      total.totalTokens = addTokens(total.totalTokens, usage.totalTokens);
    }

    return total;
  },

  /** Format token usage: "15320 input tokens (11200 cached) | 245 output tokens (31 reasoning)" */
  formatTokens: (usage: LanguageModelUsage): string => {
    // Include cached input only when the provider reports a positive count:
    const inputDetails: string[] = [];

    const cacheReadTokens = usage.inputTokenDetails.cacheReadTokens;
    if (cacheReadTokens !== undefined && cacheReadTokens > 0) inputDetails.push(`${String(cacheReadTokens)} cached`);

    const cacheWriteTokens = usage.inputTokenDetails.cacheWriteTokens;
    if (cacheWriteTokens !== undefined && cacheWriteTokens > 0) inputDetails.push(`${String(cacheWriteTokens)} written`);

    // Include reported reasoning tokens in the output breakdown:
    const outputDetails: string[] = [];

    const reasoningTokens = usage.outputTokenDetails.reasoningTokens;
    if (reasoningTokens !== undefined && reasoningTokens > 0) outputDetails.push(`${String(reasoningTokens)} reasoning`);

    return `${formatTokenCount(usage.inputTokens, inputDetails)} input tokens | ${formatTokenCount(usage.outputTokens, outputDetails)} output tokens`;
  },
};
