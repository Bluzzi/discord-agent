import type { LanguageModelUsage } from "ai";
import { OpenRouterApiError, OpenRouterSdk, tryOpenRouter } from "#/integrations/openrouter.client";
import { retryTransient } from "#/utils/retry";
import { Cache, Context, Duration, Effect, Exit, Layer, Stream } from "effect";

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
  /** Compute input and output prices (USD) from OpenRouter public pricing (fetched once per model and cached), or undefined when the model pricing is unknown */
  readonly computeUsagePrices: (modelId: string, usage: LanguageModelUsage) => Effect.Effect<{ inputPrice: number | undefined; outputPrice: number | undefined }, OpenRouterApiError>;
}>()("discord-agent/integrations/OpenRouterPricing") {
  public static readonly layer = Layer.effect(OpenRouterPricing, Effect.gen(function* () {
    const openRouter = yield* OpenRouterSdk;

    const loadModelPricing = Effect.fn("OpenRouterPricing.load")(function* (modelId: string) {
      // Find the model in the paginated model list:
      const pages = yield* tryOpenRouter(() => openRouter.models.list()).pipe(retryTransient);
      let pricing: OpenRouterModelPricing | undefined;
      yield* Stream.fromAsyncIterable(pages, (cause) => new OpenRouterApiError({ cause })).pipe(Stream.runForEach((page) => Effect.sync(() => {
        const model = page.result.data.find(({ id }) => id === modelId);
        if (model === undefined) return;
        const prompt = parsePrice(model.pricing.prompt);
        const completion = parsePrice(model.pricing.completion);
        if (prompt === undefined || completion === undefined) return;

        pricing = {
          acceptsImages: model.architecture.inputModalities.includes("image"),
          prompt,
          completion,
          inputCacheRead: parsePrice(model.pricing.inputCacheRead),
          inputCacheWrite: parsePrice(model.pricing.inputCacheWrite),
        };
      })));
      return pricing;
    });

    // Load the pricing of a model once, share concurrent loads, and retry on the next request after a failure:
    const pricingByModelId = yield* Cache.makeWith(loadModelPricing, {
      capacity: 16,
      timeToLive: (exit) => Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
    });

    const acceptsImages = Effect.fn("OpenRouterPricing.acceptsImages")(function* (modelId: string) {
      const pricing = yield* Cache.get(pricingByModelId, modelId);
      return pricing?.acceptsImages ?? true;
    });

    const computeUsagePrices = Effect.fn("OpenRouterPricing.computeUsagePrices")(function* (modelId: string, usage: LanguageModelUsage) {
      // Use the pricing for the model reported by the provider:
      const pricing = yield* Cache.get(pricingByModelId, modelId);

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
