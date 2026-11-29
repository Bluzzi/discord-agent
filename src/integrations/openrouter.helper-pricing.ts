import type { LanguageModelUsage } from "ai";
import { OpenRouterApiError, OpenRouterSdk, tryOpenRouter } from "#/integrations/openrouter.client";
import { retryTransient } from "#/utils/retry";
import { Context, Effect, Layer, Semaphore, Stream } from "effect";

type OpenRouterModelPricing = {
  acceptsImages: boolean;
  /** Price per input token, in USD */
  prompt: number;
  /** Price per output token, in USD */
  completion: number;
  /** Price per cache-read input token, in USD (undefined when unknown) */
  inputCacheRead: number | undefined;
  /** Price per cache-write input token, in USD (undefined when unknown) */
  inputCacheWrite: number | undefined;
};

const parsePrice = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;

  const price = Number(value);

  return Number.isFinite(price) ? price : undefined;
};

export class OpenRouterPricing extends Context.Service<OpenRouterPricing, {
  readonly acceptsImages: (modelId: string) => Effect.Effect<boolean, OpenRouterApiError>;
  /** Compute input and output prices (USD) from OpenRouter public pricing (fetched once and cached), or undefined when the model pricing is unknown */
  readonly computeUsagePrices: (modelId: string, usage: LanguageModelUsage) => Effect.Effect<{ inputPrice: number | undefined; outputPrice: number | undefined }, OpenRouterApiError>;
}>()("discord-agent/integrations/OpenRouterPricing") {
  public static readonly layer = Layer.effect(OpenRouterPricing, Effect.gen(function* () {
    const openRouter = yield* OpenRouterSdk;
    const pricingByModelId = new Map<string, OpenRouterModelPricing>();
    const loading = yield* Semaphore.make(1);

    // Load the pricing once, even when several replies need it at the same time:
    const loadPricing = loading.withPermits(1)(Effect.gen(function* () {
      if (pricingByModelId.size > 0) return pricingByModelId;

      // Retrieve model metadata and rebuild the pricing cache:
      const pages = yield* tryOpenRouter(() => openRouter.models.list()).pipe(retryTransient);
      yield* Stream.fromAsyncIterable(pages, (cause) => new OpenRouterApiError({ cause })).pipe(Stream.runForEach((page) => Effect.sync(() => {
        for (const model of page.result.data) {
          const prompt = parsePrice(model.pricing.prompt);
          const completion = parsePrice(model.pricing.completion);

          if (prompt === undefined || completion === undefined) continue;

          pricingByModelId.set(model.id, {
            acceptsImages: model.architecture.inputModalities.includes("image"),
            prompt,
            completion,
            inputCacheRead: parsePrice(model.pricing.inputCacheRead),
            inputCacheWrite: parsePrice(model.pricing.inputCacheWrite),
          });
        }
      })));
      return pricingByModelId;
    }).pipe(Effect.withSpan("OpenRouterPricing.load")));

    const acceptsImages = Effect.fn("OpenRouterPricing.acceptsImages")(function* (modelId: string) {
      const pricing = yield* loadPricing;
      return pricing.get(modelId)?.acceptsImages ?? true;
    });

    const computeUsagePrices = Effect.fn("OpenRouterPricing.computeUsagePrices")(function* (modelId: string, usage: LanguageModelUsage) {
      // Use the pricing for the model reported by the provider:
      const pricing = (yield* loadPricing).get(modelId);

      if (pricing === undefined) {
        return { inputPrice: undefined, outputPrice: undefined };
      }

      // Cache-write tokens are part of the input tokens but priced separately:
      const cacheWriteTokens = usage.inputTokenDetails.cacheWriteTokens ?? 0;
      const cacheReadTokens = usage.inputTokenDetails.cacheReadTokens ?? 0;
      const uncachedTokens = Math.max((usage.inputTokenDetails.noCacheTokens ?? 0) - cacheWriteTokens, 0);

      const inputPrice = uncachedTokens * pricing.prompt
        + cacheWriteTokens * (pricing.inputCacheWrite ?? pricing.prompt)
        + cacheReadTokens * (pricing.inputCacheRead ?? pricing.prompt);

      const outputPrice = (usage.outputTokens ?? 0) * pricing.completion;

      return { inputPrice, outputPrice };
    });

    return OpenRouterPricing.of({ acceptsImages, computeUsagePrices });
  }));
}
