import { DiscordClient, tryDiscord } from "#/integrations/discord.client";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { ensureDiscordChannelAndMember } from "#/tables/discord-channel.helper";
import { tableDiscordVoiceMinute } from "#/tables/discord-voice-minute.table";
import { completedVoiceMinutes, guildSessions, minuteInMs } from "#/triggers/voice-state-update.djs-event";
import { trigger } from "#/utils/trigger";
import { Effect } from "effect";
import { performance } from "node:perf_hooks";

export const discordVoiceMinuteCron = trigger.cron({
  cronName: "discord-voice-minute",
  cronPattern: "* * * * * *",
  triggerAtStartup: false,
  handler: Effect.gen(function* () {
    // Include minutes completed just before a member left or switched channels:
    const client = yield* DiscordClient;
    const postgres = yield* Postgres;
    const completed = completedVoiceMinutes.splice(0);
    const now = performance.now();
    for (const [guildId, sessions] of guildSessions) {
      const guild = client.guilds.cache.get(guildId);
      if (guild?.available !== true) continue;
      for (const [userId, session] of sessions) {
        if (session.nextMinuteAt > now) continue;
        session.nextMinuteAt += minuteInMs;
        completed.push({ guild, userId, channelId: session.channelId });
      }
    }

    yield* Effect.forEach(completed, ({ guild, userId, channelId }) => Effect.gen(function* () {
      // Seed missing references without overwriting metadata maintained by Discord events:
      const channel = guild.channels.cache.get(channelId);
      if (channel?.isVoiceBased() !== true) return;
      const member = guild.members.cache.get(userId) ?? (yield* tryDiscord(() => guild.members.fetch(userId)));
      const { guildId, channelId: storedChannelId, memberId } = yield* ensureDiscordChannelAndMember(channel, member);

      // Use the insertion time and deduplicate entries for the same member and second:
      yield* tryPostgres(() => postgres.insert(tableDiscordVoiceMinute).values({
        guildId,
        channelId: storedChannelId,
        memberId,
      }).onConflictDoNothing({
        target: [tableDiscordVoiceMinute.memberId, tableDiscordVoiceMinute.createdAt],
      }));
    }), { concurrency: "unbounded", discard: true });
  }),
});
