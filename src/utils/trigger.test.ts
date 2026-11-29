import { assert, describe, it } from "@effect/vitest";
import { Triggers } from "#/utils/trigger";
import { Context, Effect, Exit, Fiber, FiberSet, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";

// Start the triggers service in its own scope, as the application does, outside Railway (10 seconds of grace):
const startTriggers = Effect.gen(function* () {
  const scope = yield* Scope.make();
  const { fibers } = Context.get(yield* Layer.buildWithScope(Triggers.layer, scope), Triggers);
  return { scope, fibers };
});

describe("Triggers", () => {
  it.effect("lets running tasks finish before shutdown completes", () => Effect.gen(function* () {
    const { scope, fibers } = yield* startTriggers;
    let finished = false;
    yield* FiberSet.run(fibers, Effect.sleep("5 seconds").pipe(Effect.andThen(Effect.sync(() => {
      finished = true;
    }))));

    const shutdown = yield* Effect.forkChild(Scope.close(scope, Exit.void));
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(shutdown);
    assert.isTrue(finished);
  }));

  it.effect("interrupts tasks still running after the grace period", () => Effect.gen(function* () {
    const { scope, fibers } = yield* startTriggers;
    let finished = false;
    let interrupted = false;
    yield* FiberSet.run(fibers, Effect.sleep("1 minute").pipe(
      Effect.andThen(Effect.sync(() => {
        finished = true;
      })),
      Effect.onInterrupt(() => Effect.sync(() => {
        interrupted = true;
      })),
    ));

    const shutdown = yield* Effect.forkChild(Scope.close(scope, Exit.void));
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(shutdown);
    assert.isFalse(finished);
    assert.isTrue(interrupted);
  }));
});
