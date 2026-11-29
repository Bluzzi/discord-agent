import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { defaultDiscordGuildTimezone, tableDiscordGuild } from "#/tables/discord-guild.table";
import { tableDiscordMember } from "#/tables/discord-member.table";
import { tableDiscordVoiceMinute } from "#/tables/discord-voice-minute.table";
import { effectTool } from "#/utils/ai-tool";
import { formatLocalDate, localDateRangeToUtc } from "#/utils/day";
import { isoDate } from "#/utils/schema";
import { and, count, eq, gte, lte, sql } from "drizzle-orm";
import { DateTime, Effect, Schema } from "effect";

export class DiscordMetricError extends Schema.TaggedError<DiscordMetricError>()("DiscordMetricError", { message: Schema.String }) {}

export const makeDiscordMetricTools = Effect.fn("makeDiscordMetricTools")(function* ({ guildId }: { guildId: string }) {
  const postgres = yield* Postgres;

  return {
    discord_getMembersVoiceMinutesPerDay: effectTool({
      description: "Get recorded voice minutes by member and day in the guild timezone. Defaults to 30 days ago through today.",
      inputSchema: Schema.Struct({
        dateRange: Schema.Struct({
          startDate: Schema.optionalKey(isoDate),
          endDate: Schema.optionalKey(isoDate),
        }).annotate({ description: "Inclusive date range (YYYY-MM-DD)" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
      }),
      execute: ({ dateRange }) => Effect.gen(function* () {
        // Read the timezone for the current guild:
        const [guild] = yield* tryPostgres(() => postgres.select({ id: tableDiscordGuild.id, timezone: tableDiscordGuild.timezone })
          .from(tableDiscordGuild)
          .where(eq(tableDiscordGuild.guildId, guildId)));
        const timezone = guild?.timezone ?? defaultDiscordGuildTimezone;

        // Default to the last 30 local days and require an ordered range:
        const now = yield* DateTime.now;
        const startDate = dateRange.startDate ?? formatLocalDate(DateTime.subtract(now, { days: 30 }), timezone);
        const endDate = dateRange.endDate ?? formatLocalDate(now, timezone);
        if (startDate > endDate) return yield* new DiscordMetricError({ message: "startDate must be on or before endDate" });
        if (!guild) return { startDate, endDate, timezone, entries: [] };

        // Count recorded minutes per member and local day in the current guild:
        const { startAt, endAt } = localDateRangeToUtc(startDate, endDate, timezone);
        const date = sql<string>`to_char(${tableDiscordVoiceMinute.createdAt} at time zone 'UTC' at time zone ${timezone}, 'YYYY-MM-DD')`.as("voice_date");
        const entries = yield* tryPostgres(() => postgres.select({
          date,
          userId: tableDiscordMember.userId,
          displayName: sql<string>`coalesce(${tableDiscordMember.memberName}, ${tableDiscordMember.userName}, ${tableDiscordMember.userTag})`,
          minutes: count(),
        }).from(tableDiscordVoiceMinute)
          .innerJoin(tableDiscordMember, and(eq(tableDiscordVoiceMinute.memberId, tableDiscordMember.id), eq(tableDiscordVoiceMinute.guildId, tableDiscordMember.guildId)))
          .where(and(eq(tableDiscordVoiceMinute.guildId, guild.id), gte(tableDiscordVoiceMinute.createdAt, startAt), lte(tableDiscordVoiceMinute.createdAt, endAt)))
          .groupBy(date, tableDiscordMember.id)
          .orderBy(date, tableDiscordMember.userId));

        return { startDate, endDate, timezone, entries };
      }),
    }),
  };
});
