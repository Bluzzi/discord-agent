import type { LanguageModel } from "ai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { OpenRouterQuota } from "#/integrations/openrouter.helper-quota";
import { env } from "#/utils/env";
import { createGateway, wrapLanguageModel } from "ai";
import { Context, Effect, Layer, Redacted } from "effect";

export class AiModel extends Context.Service<AiModel, Exclude<LanguageModel, string>>()("discord-agent/integrations/AiModel") {
  public static readonly layer = Layer.effect(AiModel, Effect.gen(function* () {
    // Use Vercel AI Gateway (Token Pass) when its API key is configured:
    const AI_GATEWAY_API_KEY = yield* env.AI_GATEWAY_API_KEY;
    if (AI_GATEWAY_API_KEY !== undefined) {
      const gatewayProvider = createGateway({ apiKey: Redacted.value(AI_GATEWAY_API_KEY) });

      return wrapLanguageModel({
        model: gatewayProvider(yield* env.AI_GATEWAY_MODEL),
        middleware: {
          specificationVersion: "v4",
          // Remove the conversation file bytes from tool results, because AI Gateway sends provider options with the prompt:
          transformParams: ({ params }) => Promise.resolve({
            ...params,
            prompt: params.prompt.map((message) => message.role !== "tool" ? message : {
              ...message,
              content: message.content.map((part) => part.type !== "tool-result" || part.output.type !== "content" ? part : {
                ...part,
                output: {
                  ...part.output,
                  value: part.output.value.map((outputPart) => outputPart.providerOptions?.conversationFile === undefined ? outputPart : { ...outputPart, providerOptions: undefined }),
                },
              }),
            }),
          }),
        },
      });
    }

    // Otherwise use OpenRouter:
    const OPENROUTER_API_KEY = yield* env.OPENROUTER_API_KEY;
    const OPENROUTER_MODEL = yield* env.OPENROUTER_MODEL;
    const quota = yield* OpenRouterQuota;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());

    const openRouterProvider = createOpenRouter({
      apiKey: Redacted.value(OPENROUTER_API_KEY),
      // Report quota failures from model requests (the provider expects a fetch function):
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (response.status === 429 || response.status === 402) {
          runFork(quota.reportFailure(response.status, response.headers.get("x-ratelimit-reset")));
        }
        return response;
      },
    });

    return openRouterProvider(OPENROUTER_MODEL);
  }));
}
