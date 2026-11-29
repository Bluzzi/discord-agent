import { OpenRouter } from "@openrouter/sdk";
import { env } from "#/utils/env";
import { isTransientFailure } from "#/utils/retry";
import { Context, Effect, Layer, Redacted, Schema } from "effect";

export class OpenRouterApiError extends Schema.TaggedError<OpenRouterApiError>()("OpenRouterApiError", { cause: Schema.Defect() }) {
  public override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }

  public get retryable() {
    return isTransientFailure(this.cause);
  }
}

/** Run an OpenRouter management API call with a timeout and keep its rejection as a typed failure */
export const tryOpenRouter = <A>(call: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({
  try: call,
  catch: (cause) => new OpenRouterApiError({ cause }),
}).pipe(Effect.timeoutOrElse({
  duration: "20 seconds",
  orElse: () => Effect.fail(new OpenRouterApiError({ cause: new Error("OpenRouter request timed out") })),
}));

export class OpenRouterSdk extends Context.Service<OpenRouterSdk, OpenRouter>()("discord-agent/integrations/OpenRouterSdk") {
  // Let callers decide which management API reads are retried:
  public static readonly layer = Layer.effect(OpenRouterSdk, Effect.gen(function* () {
    const OPENROUTER_API_KEY = yield* env.OPENROUTER_API_KEY;
    return new OpenRouter({ apiKey: Redacted.value(OPENROUTER_API_KEY), retryConfig: { strategy: "none" } });
  }));
}
