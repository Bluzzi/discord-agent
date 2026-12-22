import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { tableDiscordChannel } from "#/tables/discord-channel.table";
import { defaultDiscordGuildTimezone, tableDiscordGuild } from "#/tables/discord-guild.table";
import { tableDiscordMember } from "#/tables/discord-member.table";
import { tableDiscordMessage } from "#/tables/discord-message.table";
import { tableDiscordVoiceMinute } from "#/tables/discord-voice-minute.table";
import { effectTool } from "#/utils/ai-tool";
import { metricInput, resolveMetricDateRange, selectPeriodStart } from "#/utils/metric";
import { and, asc, count, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

const memberDisplayName = sql<string | null>`coalesce(${tableDiscordMember.memberName}, ${tableDiscordMember.userName}, ${tableDiscordMember.userTag})`;

export const makeDiscordMetricTools = Effect.fn("makeDiscordMetricTools")(function* ({ guildId }: { guildId: string }) {
  const postgres = yield* Postgres;

  return {
    discordMetric_countMessages: effectTool({
      description: "Count messages sent in the guild, split by period, member and channel.",
      inputSchema: Schema.Struct({
        dateRange: metricInput.dateRange,
        period: metricInput.period,
        groupBy: metricInput.groupBy(["member", "channel"]),
        userIds: metricInput.snowflakes("Keep only these user IDs"),
        channelIds: metricInput.snowflakes("Keep only these channel or thread IDs"),
        limit: metricInput.limit,
      }),
      execute: (input) => Effect.gen(function* () {
        // Read the current guild and resolve the range in its timezone:
        const [guild] = yield* tryPostgres(() => postgres.select({ id: tableDiscordGuild.id, timezone: tableDiscordGuild.timezone })
          .from(tableDiscordGuild)
          .where(eq(tableDiscordGuild.guildId, guildId)));
        const timezone = guild?.timezone ?? defaultDiscordGuildTimezone;
        const { startDate, endDate, startAt, endAt } = yield* resolveMetricDateRange(input.dateRange, timezone);
        if (!guild) return { startDate, endDate, timezone, rows: [] };

        // Count messages per requested dimension in the current guild:
        const byPeriod = input.period === undefined ? undefined : selectPeriodStart(tableDiscordMessage.createdAt, input.period, timezone);
        const byMember = input.groupBy?.includes("member") ?? false;
        const byChannel = input.groupBy?.includes("channel") ?? false;
        const rows = yield* tryPostgres(() => postgres.select({
          ...(byPeriod === undefined ? {} : { periodStart: byPeriod }),
          ...(byMember ? { userId: tableDiscordMember.userId, displayName: memberDisplayName, memberType: tableDiscordMember.memberType } : {}),
          ...(byChannel ? { channelId: tableDiscordChannel.channelId, channelName: tableDiscordChannel.channelName } : {}),
          messageCount: count(),
        }).from(tableDiscordMessage)
          .innerJoin(tableDiscordMember, and(eq(tableDiscordMessage.memberId, tableDiscordMember.id), eq(tableDiscordMessage.guildId, tableDiscordMember.guildId)))
          .innerJoin(tableDiscordChannel, and(eq(tableDiscordMessage.channelId, tableDiscordChannel.id), eq(tableDiscordMessage.guildId, tableDiscordChannel.guildId)))
          .where(and(
            eq(tableDiscordMessage.guildId, guild.id),
            gte(tableDiscordMessage.createdAt, startAt),
            lte(tableDiscordMessage.createdAt, endAt),
            input.userIds === undefined ? undefined : inArray(tableDiscordMember.userId, [...input.userIds]),
            input.channelIds === undefined ? undefined : inArray(tableDiscordChannel.channelId, [...input.channelIds]),
          ))
          .groupBy(...[
            ...(byPeriod === undefined ? [] : [byPeriod]),
            ...(byMember ? [tableDiscordMember.id] : []),
            ...(byChannel ? [tableDiscordChannel.id] : []),
          ])
          .orderBy(...(byPeriod === undefined ? [] : [asc(byPeriod)]), desc(count()))
          .limit(input.limit ?? 200));

        return { startDate, endDate, timezone, rows };
      }),
    }),

    discordMetric_countVoiceMinutes: effectTool({
      description: "Count minutes spent in voice channels in the guild, split by period, member and channel.",
      inputSchema: Schema.Struct({
        dateRange: metricInput.dateRange,
        period: metricInput.period,
        groupBy: metricInput.groupBy(["member", "channel"]),
        userIds: metricInput.snowflakes("Keep only these user IDs"),
        channelIds: metricInput.snowflakes("Keep only these voice channel IDs"),
        limit: metricInput.limit,
      }),
      execute: (input) => Effect.gen(function* () {
        // Read the current guild and resolve the range in its timezone:
        const [guild] = yield* tryPostgres(() => postgres.select({ id: tableDiscordGuild.id, timezone: tableDiscordGuild.timezone })
          .from(tableDiscordGuild)
          .where(eq(tableDiscordGuild.guildId, guildId)));
        const timezone = guild?.timezone ?? defaultDiscordGuildTimezone;
        const { startDate, endDate, startAt, endAt } = yield* resolveMetricDateRange(input.dateRange, timezone);
        if (!guild) return { startDate, endDate, timezone, rows: [] };

        // Count recorded voice minutes per requested dimension in the current guild:
        const byPeriod = input.period === undefined ? undefined : selectPeriodStart(tableDiscordVoiceMinute.createdAt, input.period, timezone);
        const byMember = input.groupBy?.includes("member") ?? false;
        const byChannel = input.groupBy?.includes("channel") ?? false;
        const rows = yield* tryPostgres(() => postgres.select({
          ...(byPeriod === undefined ? {} : { periodStart: byPeriod }),
          ...(byMember ? { userId: tableDiscordMember.userId, displayName: memberDisplayName, memberType: tableDiscordMember.memberType } : {}),
          ...(byChannel ? { channelId: tableDiscordChannel.channelId, channelName: tableDiscordChannel.channelName } : {}),
          voiceMinutes: count(),
        }).from(tableDiscordVoiceMinute)
          .innerJoin(tableDiscordMember, and(eq(tableDiscordVoiceMinute.memberId, tableDiscordMember.id), eq(tableDiscordVoiceMinute.guildId, tableDiscordMember.guildId)))
          .innerJoin(tableDiscordChannel, and(eq(tableDiscordVoiceMinute.channelId, tableDiscordChannel.id), eq(tableDiscordVoiceMinute.guildId, tableDiscordChannel.guildId)))
          .where(and(
            eq(tableDiscordVoiceMinute.guildId, guild.id),
            gte(tableDiscordVoiceMinute.createdAt, startAt),
            lte(tableDiscordVoiceMinute.createdAt, endAt),
            input.userIds === undefined ? undefined : inArray(tableDiscordMember.userId, [...input.userIds]),
            input.channelIds === undefined ? undefined : inArray(tableDiscordChannel.channelId, [...input.channelIds]),
          ))
          .groupBy(...[
            ...(byPeriod === undefined ? [] : [byPeriod]),
            ...(byMember ? [tableDiscordMember.id] : []),
            ...(byChannel ? [tableDiscordChannel.id] : []),
          ])
          .orderBy(...(byPeriod === undefined ? [] : [asc(byPeriod)]), desc(count()))
          .limit(input.limit ?? 200));

        return { startDate, endDate, timezone, rows };
      }),
    }),
  };
});
