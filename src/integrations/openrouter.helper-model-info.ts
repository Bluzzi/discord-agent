import { OpenRouterApiError, OpenRouterSdk, tryOpenRouter } from "#/integrations/openrouter.client";
import { retryTransient } from "#/utils/retry";
import { Cache, Context, Duration, Effect, Exit, Layer, Stream } from "effect";

type OpenRouterModelPricing = {
  acceptsImages: boolean;
};

export class OpenRouterPricing extends Context.Service<OpenRouterPricing, {
  readonly acceptsImages: (modelId: string) => Effect.Effect<boolean, OpenRouterApiError>;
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

        pricing = {
          acceptsImages: model.architecture.inputModalities.includes("image"),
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

    return OpenRouterPricing.of({ acceptsImages });
  }));
}
