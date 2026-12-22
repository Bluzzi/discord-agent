import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { formatLocalDate, localDateRangeToUtc } from "#/utils/day";
import { isoDate } from "#/utils/schema";
import { sql } from "drizzle-orm";
import { DateTime, Effect, Schema } from "effect";

export class MetricError extends Schema.TaggedError<MetricError>()("MetricError", { message: Schema.String }) {}

/** Inputs shared by the metric tools */
export const metricInput = {
  dateRange: Schema.Struct({
    startDate: Schema.optionalKey(isoDate),
    endDate: Schema.optionalKey(isoDate),
  }).annotate({ description: "Inclusive date range (YYYY-MM-DD) in the local timezone. Defaults to 30 days ago through today." }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  period: Schema.optionalKey(Schema.Literals(["day", "week", "month", "year"]).annotate({ description: "Split rows by calendar period, returned as its start date. Weeks start on Monday. Omit for totals over the range." })),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000)).annotate({ description: "Maximum rows, default 200. Rows are sorted by period, then by value descending." })),
  snowflakes: (description: string) => Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^[1-9]\d{16,19}$/u))).check(Schema.isMinLength(1)).annotate({ description })),
  groupBy: <const Dimensions extends readonly [string, ...string[]]>(dimensions: Dimensions) => {
    return Schema.optionalKey(Schema.Array(Schema.Literals(dimensions)).annotate({ description: "Split rows by these dimensions. Omit for totals." }));
  },
};

/** Default a local date range to the last 30 days, check its order and convert it to UTC bounds */
export const resolveMetricDateRange = Effect.fn("resolveMetricDateRange")(function* (range: { startDate?: string; endDate?: string }, timezone: string) {
  const now = yield* DateTime.now;
  const startDate = range.startDate ?? formatLocalDate(DateTime.subtract(now, { days: 30 }), timezone);
  const endDate = range.endDate ?? formatLocalDate(now, timezone);
  if (startDate > endDate) return yield* new MetricError({ message: "startDate must be on or before endDate" });

  return { startDate, endDate, ...localDateRangeToUtc(startDate, endDate, timezone) };
});

/** Select the local start date (YYYY-MM-DD) of the period containing a UTC timestamp, usable in `groupBy` and `orderBy` */
export const selectPeriodStart = (column: AnyPgColumn, unit: string, timezone: string) => {
  return sql<string>`to_char(date_trunc(${unit}, ${column} at time zone 'UTC' at time zone ${timezone}), 'YYYY-MM-DD')`.as("period_start");
};
