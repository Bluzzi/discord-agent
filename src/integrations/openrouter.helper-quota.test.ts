import { assert, describe, it } from "@effect/vitest";
import { OpenRouterQuota } from "#/integrations/openrouter.helper-quota";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

const minute = 60_000;

describe("OpenRouterQuota", () => {
  it.effect("is available by default", () => Effect.gen(function* () {
    const quota = yield* OpenRouterQuota;
    assert.isFalse(yield* quota.isExhausted);
  }).pipe(Effect.provide(OpenRouterQuota.layer)));

  it.effect("waits until the 429 reset timestamp", () => Effect.gen(function* () {
    const quota = yield* OpenRouterQuota;
    yield* TestClock.setTime(1_000_000);
    yield* quota.reportFailure(429, String(1_000_000 + 5 * minute));
    assert.isTrue(yield* quota.isExhausted);

    yield* TestClock.adjust(5 * minute - 1);
    assert.isTrue(yield* quota.isExhausted);
    yield* TestClock.adjust(1);
    assert.isFalse(yield* quota.isExhausted);
  }).pipe(Effect.provide(OpenRouterQuota.layer)));

  it.effect("waits two minutes after a 429 without a usable reset timestamp", () => Effect.gen(function* () {
    const quota = yield* OpenRouterQuota;
    yield* TestClock.setTime(1_000_000);
    yield* quota.reportFailure(429, "not-a-timestamp");

    yield* TestClock.adjust(2 * minute - 1);
    assert.isTrue(yield* quota.isExhausted);
    yield* TestClock.adjust(1);
    assert.isFalse(yield* quota.isExhausted);
  }).pipe(Effect.provide(OpenRouterQuota.layer)));

  it.effect("ignores a reset timestamp in the past", () => Effect.gen(function* () {
    const quota = yield* OpenRouterQuota;
    yield* TestClock.setTime(1_000_000);
    yield* quota.reportFailure(429, String(1_000_000 - minute));

    yield* TestClock.adjust(2 * minute - 1);
    assert.isTrue(yield* quota.isExhausted);
  }).pipe(Effect.provide(OpenRouterQuota.layer)));

  it.effect("waits an hour after a 402 and ignores other statuses", () => Effect.gen(function* () {
    const quota = yield* OpenRouterQuota;
    yield* quota.reportFailure(500, null);
    assert.isFalse(yield* quota.isExhausted);

    yield* quota.reportFailure(402, null);
    yield* TestClock.adjust(60 * minute - 1);
    assert.isTrue(yield* quota.isExhausted);
    yield* TestClock.adjust(1);
    assert.isFalse(yield* quota.isExhausted);
  }).pipe(Effect.provide(OpenRouterQuota.layer)));

  it.effect("follows the limits recomputed by the refresh", () => Effect.gen(function* () {
    const quota = yield* OpenRouterQuota;
    yield* quota.update({ creditsExhausted: true, freeDailyExhausted: false });
    assert.isTrue(yield* quota.isExhausted);
    yield* quota.update({ creditsExhausted: false, freeDailyExhausted: true });
    assert.isTrue(yield* quota.isExhausted);
    yield* quota.update({ creditsExhausted: false, freeDailyExhausted: false });
    assert.isFalse(yield* quota.isExhausted);
  }).pipe(Effect.provide(OpenRouterQuota.layer)));
});
