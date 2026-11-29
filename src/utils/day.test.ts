import { assert, describe, it } from "@effect/vitest";
import { formatFrenchDateTime, formatLocalDate, localDateRangeToUtc } from "#/utils/day";
import { DateTime } from "effect";

describe("localDateRangeToUtc", () => {
  it("converts local day boundaries to UTC instants", () => {
    const { startAt, endAt } = localDateRangeToUtc("2026-11-01", "2026-11-30", "Europe/Paris");
    assert.strictEqual(startAt.toISOString(), "2026-10-31T23:00:00.000Z");
    assert.strictEqual(endAt.toISOString(), "2026-11-30T22:59:59.999Z");
  });

  it("keeps the local calendar across daylight saving changes", () => {
    // Paris switches to summer time on 2026-03-29 and back to winter time on 2026-10-25:
    const spring = localDateRangeToUtc("2026-03-29", "2026-03-29", "Europe/Paris");
    assert.strictEqual(spring.startAt.toISOString(), "2026-03-28T23:00:00.000Z");
    assert.strictEqual(spring.endAt.toISOString(), "2026-03-29T21:59:59.999Z");

    const autumn = localDateRangeToUtc("2026-10-25", "2026-10-25", "Europe/Paris");
    assert.strictEqual(autumn.startAt.toISOString(), "2026-10-24T22:00:00.000Z");
    assert.strictEqual(autumn.endAt.toISOString(), "2026-10-25T22:59:59.999Z");
  });

  it("does not depend on the host timezone for other zones", () => {
    const { startAt, endAt } = localDateRangeToUtc("2026-06-15", "2026-06-15", "America/New_York");
    assert.strictEqual(startAt.toISOString(), "2026-06-15T04:00:00.000Z");
    assert.strictEqual(endAt.toISOString(), "2026-06-16T03:59:59.999Z");
  });
});

describe("formatLocalDate", () => {
  it("uses the local calendar day around midnight UTC", () => {
    const instant = DateTime.makeUnsafe("2026-11-28T23:30:00Z");
    assert.strictEqual(formatLocalDate(instant, "Europe/Paris"), "2026-11-29");
    assert.strictEqual(formatLocalDate(instant, "America/New_York"), "2026-11-28");
  });
});

describe("formatFrenchDateTime", () => {
  it("formats the local wall-clock time in French", () => {
    assert.strictEqual(formatFrenchDateTime(DateTime.makeUnsafe("2026-07-14T08:05:00Z"), "Europe/Paris"), "14/07/2026 à 10h05");
  });
});
