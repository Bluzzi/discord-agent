import { tryDiscord } from "#/integrations/discord.client";
import { DiscordVoiceSessions } from "#/integrations/discord.helper-voice";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { ensureDiscordChannelAndMember } from "#/tables/discord-channel.helper";
import { tableDiscordVoiceMinute } from "#/tables/discord-voice-minute.table";
import { trigger } from "#/utils/trigger";
import { Effect } from "effect";

export const discordVoiceMinuteTrigger = Effect.gen(function* () {
  const voiceSessions = yield* DiscordVoiceSessions;

  // Track joins and leaves, stop counting while the bot cannot observe a guild, and save completed minutes:
  yield* Effect.all([
    trigger.discordEvent({ eventName: "voiceStateUpdate", handler: voiceSessions.update }),
    trigger.discordEvent({ eventName: "guildCreate", handler: voiceSessions.seedGuild }),
    trigger.discordEvent({ eventName: "guildAvailable", handler: voiceSessions.seedGuild }),
    trigger.discordEvent({ eventName: "guildDelete", handler: (guild) => voiceSessions.forgetGuild(guild.id) }),
    trigger.discordEvent({ eventName: "guildUnavailable", handler: (guild) => voiceSessions.forgetGuild(guild.id) }),
    trigger.discordEvent({ eventName: "shardReconnecting", handler: voiceSessions.disconnectShard }),
    trigger.discordEvent({ eventName: "shardDisconnect", handler: (_event, shardId) => voiceSessions.disconnectShard(shardId) }),
    trigger.discordEvent({ eventName: "shardReady", handler: voiceSessions.connectShard }),
    trigger.discordEvent({ eventName: "shardResume", handler: voiceSessions.connectShard }),

    // Save the completed voice minutes:
    trigger.cron({
      cronName: "discord-voice-minute",
      cronPattern: "*/10 * * * * *",
      triggerAtStartup: false,
      handler: Effect.gen(function* () {
        const postgres = yield* Postgres;
        const completed = yield* voiceSessions.takeCompletedMinutes;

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
    }),
  ], { discard: true });
});
