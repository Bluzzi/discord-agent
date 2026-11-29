import { Clock, Context, Effect, Layer } from "effect";

// Recheck insufficient credits after an hour:
const INSUFFICIENT_CREDITS_DELAY_MS = 60 * 60 * 1000;
// Delay applied when OpenRouter returns 429 without any reset information (short retry window):
const UNKNOWN_RATE_LIMIT_DELAY_MS = 2 * 60 * 1000;

const parseEpochTimestamp = (value: string | null): number | undefined => {
  if (value === null) return undefined;

  const timestamp = Number(value);

  return Number.isFinite(timestamp) ? timestamp : undefined;
};

export class OpenRouterQuota extends Context.Service<OpenRouterQuota, {
  /** True when the configured model is blocked by a credit or rate limit */
  readonly isExhausted: Effect.Effect<boolean>;
  /** Record a 402 or 429 response returned for a real AI call */
  readonly reportFailure: (statusCode: number, rateLimitResetHeader: string | null) => Effect.Effect<void>;
  /** Replace the limits recomputed by the quota refresh */
  readonly update: (limits: { creditsExhausted: boolean; freeDailyExhausted: boolean }) => Effect.Effect<void>;
}>()("discord-agent/integrations/OpenRouterQuota") {
  public static readonly layer = Layer.sync(OpenRouterQuota, () => {
    const state = {
      /** Recomputed at each refresh: no usable credit left for the key or the account */
      creditsExhausted: false,
      /** Recomputed at each refresh: the configured model is subject to the exhausted free daily quota */
      freeDailyExhausted: false,
      /** Timestamp until which OpenRouter rate-limited (429) real AI calls */
      rateLimitedUntilTimestamp: 0,
      /** Timestamp until which OpenRouter refused real AI calls with 402 (insufficient credits) */
      insufficientCreditsUntilTimestamp: 0,
    };

    const isExhausted = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      return state.creditsExhausted
        || state.freeDailyExhausted
        || state.rateLimitedUntilTimestamp > now
        || state.insufficientCreditsUntilTimestamp > now;
    });

    const reportFailure = Effect.fn("OpenRouterQuota.reportFailure")(function* (statusCode: number, rateLimitResetHeader: string | null) {
      const now = yield* Clock.currentTimeMillis;

      // 402: OpenRouter refused a real AI call because no credits are left:
      if (statusCode === 402) {
        state.insufficientCreditsUntilTimestamp = Math.max(state.insufficientCreditsUntilTimestamp, now + INSUFFICIENT_CREDITS_DELAY_MS);

        yield* Effect.logWarning("OpenRouter 402 (insufficient credits)");
        return;
      }

      // 429: OpenRouter rate-limited a real AI call, trust the reset timestamp (epoch ms) when OpenRouter provides one:
      if (statusCode !== 429) return;
      const resetTimestamp = parseEpochTimestamp(rateLimitResetHeader);
      const retryDelayMs = resetTimestamp !== undefined && resetTimestamp > now ? resetTimestamp - now : UNKNOWN_RATE_LIMIT_DELAY_MS;
      state.rateLimitedUntilTimestamp = Math.max(state.rateLimitedUntilTimestamp, now + retryDelayMs);
      yield* Effect.logWarning(`OpenRouter 429 rate limit (retry in ${String(retryDelayMs)} ms)`);
    });

    const update = (limits: { creditsExhausted: boolean; freeDailyExhausted: boolean }) => Effect.sync(() => {
      state.creditsExhausted = limits.creditsExhausted;
      state.freeDailyExhausted = limits.freeDailyExhausted;
    });

    return OpenRouterQuota.of({ isExhausted, reportFailure, update });
  });
}
