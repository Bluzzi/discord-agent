import type { Duration } from "effect";
import { env } from "#/utils/env";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { Sandbox } from "railway";

export class RailwayError extends Schema.TaggedError<RailwayError>()("RailwayError", { cause: Schema.Defect() }) {
  public override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** Run a Railway sandbox call with a timeout and keep its rejection as a typed failure */
export const tryRailway = <A>(call: () => Promise<A>, timeout: Duration.Input = "60 seconds") => Effect.tryPromise({
  try: call,
  catch: (cause) => new RailwayError({ cause }),
}).pipe(Effect.timeoutOrElse({
  duration: timeout,
  orElse: () => Effect.fail(new RailwayError({ cause: new Error("Railway request timed out") })),
}));

export class Railway extends Context.Service<Railway, {
  readonly isConfigured: boolean;
  readonly create: Effect.Effect<Sandbox, RailwayError>;
  readonly connect: (sandboxId: string) => Effect.Effect<Sandbox, RailwayError>;
}>()("discord-agent/integrations/Railway") {
  // Authenticate sandbox calls with the project token, or fail them when Railway is not configured:
  public static readonly layer = Layer.effect(Railway, Effect.gen(function* () {
    const RAILWAY_TOKEN = yield* env.RAILWAY_TOKEN;
    const notConfigured = new RailwayError({ cause: new Error("Railway is not configured") });
    const token = RAILWAY_TOKEN === undefined ? undefined : Redacted.value(RAILWAY_TOKEN);

    return Railway.of({
      isConfigured: token !== undefined,
      create: token === undefined ? Effect.fail(notConfigured) : tryRailway(() => Sandbox.create({ token, authType: "project-token", idleTimeoutMinutes: 5, networkIsolation: "ISOLATED" })),
      connect: (sandboxId) => token === undefined ? Effect.fail(notConfigured) : tryRailway(() => Sandbox.connect(sandboxId, { token, authType: "project-token" })),
    });
  }));
}
