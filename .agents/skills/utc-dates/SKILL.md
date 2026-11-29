---
name: utc-dates
description: MUST be loaded before writing or reviewing date and time handling in Discord Agent. Covers Effect DateTime, UTC timestamps, date-only inputs, and operations that require a local timezone.
---

# UTC dates and local calendar operations

Use UTC for work on instants, database storage, and transfers. Apply a timezone only where the operation depends on a local calendar or clock. Dates use Effect `DateTime`, and the shared conversions live in [src/utils/day.ts](../../../src/utils/day.ts).

## Rules

- Read the current instant with `DateTime.now` or `Clock` inside Effect code, never with `Date.now()` or `new Date()`, so tests control time with `TestClock`.
- Use UTC for instant comparisons, sorting, and elapsed-duration arithmetic.
- Use the operation's intended timezone to interpret a date or wall-clock time, calculate calendar boundaries with `DateTime.startOf` or `DateTime.endOf`, group by local day, week, or month, or add calendar periods that must preserve local clock time across daylight saving changes.
- Use the intended timezone when formatting a date or time for local display, such as `formatLocalDate` or `formatFrenchDateTime`.
- Convert local boundaries back to UTC before passing them to the database. Interpreting a date-only value directly in the target timezone keeps its calendar date independent of the host timezone.

```ts
const start = DateTime.makeZonedUnsafe(startDate, { timeZone, adjustForTimeZone: true });
const startAt = DateTime.toDateUtc(DateTime.startOf(start, "day"));
```

## Constraints

- MUST store instants in UTC and transfer them as UTC timestamps, such as ISO 8601 strings ending in `Z` or Unix timestamps with an explicit unit.
- MUST keep date-only inputs as `YYYY-MM-DD` until a calendar operation interprets them. A date-only value carries no offset.
- MUST convert a zoned `DateTime` to a JavaScript `Date` with `DateTime.toDateUtc`. `DateTime.toDate` stores the local wall-clock time in the UTC fields and shifts the instant.
- NEVER apply a local timezone to storage, transport, or instant arithmetic.
