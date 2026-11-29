import type { ClientEvents } from "discord.js";
import { DiscordClient } from "#/integrations/discord.client";
import { env } from "#/utils/env";
import { Cause, Context, Duration, Effect, Fiber, FiberSet, Layer, Schedule } from "effect";

/** Tracks every running event handler and cron occurrence so shutdown can let them finish */
export class Triggers extends Context.Service<Triggers, { readonly fibers: FiberSet.FiberSet }>()("discord-agent/utils/Triggers") {
  public static readonly layer = Layer.effect(Triggers, Effect.gen(function* () {
    // Keep a safety margin before Railway sends SIGKILL, or a short delay outside Railway:
    const drainingSeconds = yield* env.RAILWAY_DEPLOYMENT_DRAINING_SECONDS;
    const gracePeriod = Duration.seconds(drainingSeconds > 0 ? Math.max(drainingSeconds - 5, 1) : 10);
    const fibers = yield* FiberSet.make();

    // Wait for in-flight work before the fiber set interrupts what remains:
    yield* Effect.addFinalizer(() => Effect.gen(function* () {
      const running = yield* FiberSet.size(fibers);
      if (running === 0) return;
      yield* Effect.logInfo(`Shutdown: waiting up to ${Duration.format(gracePeriod)} for ${String(running)} running task(s)`);
      yield* FiberSet.awaitEmpty(fibers).pipe(Effect.timeoutOrElse({
        duration: gracePeriod,
        orElse: () => Effect.logWarning("Shutdown: interrupting the remaining tasks"),
      }));
    }));

    return { fibers };
  }));
}

// Keep interruptions as they are and log any other failure:
const logFailure = (label: string) => <R>(effect: Effect.Effect<void, unknown, R>) => effect.pipe(
  Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.logError(label, cause)),
);

const discordEvent = Effect.fnUntraced(function* <K extends keyof ClientEvents, R = never>({ eventName, handler, onError }: {
  eventName: K;
  handler: (...args: ClientEvents[K]) => Effect.Effect<void, unknown, R>;
  onError?: (error: unknown, ...args: ClientEvents[K]) => Effect.Effect<void, unknown, R>;
}) {
  const client = yield* DiscordClient;
  const { fibers } = yield* Triggers;
  const run = yield* FiberSet.runtime(fibers)<R>();

  // Route event failures to the caller's handler or the default logger:
  const listener = (...args: ClientEvents[K]) => {
    run(handler(...args).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        if (onError !== undefined) return onError(Cause.squash(cause), ...args);
        return Effect.logError(`Discord \`${eventName}\` event error:`, cause);
      }),
      logFailure(`Discord \`${eventName}\` error handler failed:`),
      Effect.withSpan(`discord.${eventName}`),
    ));
  };

  // Listen until the application scope closes:
  yield* Effect.acquireRelease(
    Effect.sync(() => client.on(eventName, listener)),
    () => Effect.sync(() => client.off(eventName, listener)),
  );
});

const cron = Effect.fnUntraced(function* <R = never>({ cronName, cronPattern, triggerAtStartup, handler }: {
  cronName: string;
  cronPattern: string;
  triggerAtStartup: boolean;
  handler: Effect.Effect<void, unknown, R>;
}) {
  const { fibers } = yield* Triggers;
  const run = yield* FiberSet.runtime(fibers)<R>();

  // Run each occurrence in the shared fiber set so shutdown lets it finish:
  const job = handler.pipe(logFailure(`Cron \`${cronName}\` error:`), Effect.withSpan(`cron.${cronName}`));
  const occurrence = Effect.suspend(() => Fiber.await(run(job)));

  // Register the schedule and optionally trigger its first run immediately:
  const schedule = Schedule.cron(cronPattern);
  yield* (triggerAtStartup ? occurrence.pipe(Effect.repeat(schedule)) : occurrence.pipe(Effect.schedule(schedule))).pipe(Effect.forkScoped);
});

export const trigger = { discordEvent, cron };
