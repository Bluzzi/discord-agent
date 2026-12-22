import { OpenRouterApiError, OpenRouterSdk, tryOpenRouter } from "#/integrations/openrouter.client";
import { retryTransient } from "#/utils/retry";
import { Cache, Context, Duration, Effect, Exit, Layer, Stream } from "effect";

type OpenRouterModelDetails = {
  acceptsImages: boolean;
};

export class OpenRouterModelInfo extends Context.Service<OpenRouterModelInfo, {
  readonly acceptsImages: (modelId: string) => Effect.Effect<boolean, OpenRouterApiError>;
}>()("discord-agent/integrations/OpenRouterModelInfo") {
  public static readonly layer = Layer.effect(OpenRouterModelInfo, Effect.gen(function* () {
    const openRouter = yield* OpenRouterSdk;

    const loadModelInfo = Effect.fn("OpenRouterModelInfo.load")(function* (modelId: string) {
      // Find the model in the paginated model list:
      const pages = yield* tryOpenRouter(() => openRouter.models.list()).pipe(retryTransient);
      let modelInfo: OpenRouterModelDetails | undefined;
      yield* Stream.fromAsyncIterable(pages, (cause) => new OpenRouterApiError({ cause })).pipe(Stream.runForEach((page) => Effect.sync(() => {
        const model = page.result.data.find(({ id }) => id === modelId);
        if (model === undefined) return;

        modelInfo = {
          acceptsImages: model.architecture.inputModalities.includes("image"),
        };
      })));
      return modelInfo;
    });

    // Load the info of a model once, share concurrent loads, and retry on the next request after a failure:
    const modelInfoByModelId = yield* Cache.makeWith(loadModelInfo, {
      capacity: 16,
      timeToLive: (exit) => Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
    });

    const acceptsImages = Effect.fn("OpenRouterModelInfo.acceptsImages")(function* (modelId: string) {
      const modelInfo = yield* Cache.get(modelInfoByModelId, modelId);
      return modelInfo?.acceptsImages ?? true;
    });

    return OpenRouterModelInfo.of({ acceptsImages });
  }));
}
