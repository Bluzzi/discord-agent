import { DateTime } from "effect";

const pad = (value: number) => String(value).padStart(2, "0");

/** Format an instant as a local `YYYY-MM-DD` date in the given timezone */
export const formatLocalDate = (instant: DateTime.DateTime, timeZone: string): string => {
  return DateTime.formatIsoDate(DateTime.setZoneNamedUnsafe(instant, timeZone));
};

/** Format an instant as a French local date and time, such as `28/11/2026 à 14h05` */
export const formatFrenchDateTime = (instant: DateTime.DateTime, timeZone: string): string => {
  const { day, month, year, hour, minute } = DateTime.toParts(DateTime.setZoneNamedUnsafe(instant, timeZone));
  return `${pad(day)}/${pad(month)}/${String(year)} à ${pad(hour)}h${pad(minute)}`;
};

/** Convert an inclusive range of local `YYYY-MM-DD` dates to UTC instants for storage queries */
export const localDateRangeToUtc = (startDate: string, endDate: string, timeZone: string): { startAt: Date; endAt: Date } => {
  // Interpret each date-only value as a calendar day in the timezone:
  const start = DateTime.makeZonedUnsafe(startDate, { timeZone, adjustForTimeZone: true });
  const end = DateTime.makeZonedUnsafe(endDate, { timeZone, adjustForTimeZone: true });

  return {
    startAt: DateTime.toDateUtc(DateTime.startOf(start, "day")),
    endAt: DateTime.toDateUtc(DateTime.endOf(end, "day")),
  };
};
