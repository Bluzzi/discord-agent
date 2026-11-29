import { env } from "#/utils/env";
import { isTransientFailure } from "#/utils/retry";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import Exa from "exa-js";

export class ExaError extends Schema.TaggedError<ExaError>()("ExaError", { cause: Schema.Defect() }) {
  public override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }

  public get retryable() {
    return isTransientFailure(this.cause);
  }
}

/** Run an Exa API call with a timeout and keep its rejection as a typed failure */
export const tryExa = <A>(call: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({
  try: call,
  catch: (cause) => new ExaError({ cause }),
}).pipe(Effect.timeoutOrElse({
  duration: "10 seconds",
  orElse: () => Effect.fail(new ExaError({ cause: new Error("Exa request timed out") })),
}));

export class ExaClient extends Context.Service<ExaClient, Exa>()("discord-agent/integrations/ExaClient") {
  // Resolve the API key on request so an empty key only fails web search:
  public static readonly layer = Layer.effect(ExaClient, Effect.gen(function* () {
    const EXA_API_KEY = yield* env.EXA_API_KEY;
    return new Exa(() => Redacted.value(EXA_API_KEY), {
      baseURL: "https://api.exa.ai",
      fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
    });
  }));
}
