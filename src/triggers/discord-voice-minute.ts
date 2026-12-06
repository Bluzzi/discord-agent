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
        const unsaved: typeof completed = [];

        yield* Effect.forEach(completed, (minute) => Effect.gen(function* () {
          // Seed missing references without overwriting metadata maintained by Discord events:
          const { guild, userId, channelId, muted, deafened, completedAt } = minute;
          const channel = guild.channels.cache.get(channelId);
          if (channel?.isVoiceBased() !== true) return;
          const member = guild.members.cache.get(userId) ?? (yield* tryDiscord(() => guild.members.fetch(userId)));
          const { guildId, channelId: storedChannelId, memberId } = yield* ensureDiscordChannelAndMember(channel, member);

          // Use the completion time and deduplicate entries for the same member and second, a member neither muted nor deafened counts as speaking:
          yield* tryPostgres(() => postgres.insert(tableDiscordVoiceMinute).values({
            guildId,
            channelId: storedChannelId,
            memberId,
            muted,
            deafened,
            speaking: !muted && !deafened,
            createdAt: completedAt,
          }).onConflictDoNothing({
            target: [tableDiscordVoiceMinute.memberId, tableDiscordVoiceMinute.createdAt],
          }));
        }).pipe(
          // Keep the minute for the next run when PostgreSQL fails, and drop it when Discord cannot resolve the member:
          Effect.catchTag("PostgresError", () => Effect.sync(() => unsaved.push(minute))),
          Effect.catch((error) => Effect.logWarning(`Voice minute of ${minute.userId} not saved:`, error)),
        ), { concurrency: "unbounded", discard: true });

        // Retry the minutes PostgreSQL could not save on the next run:
        if (unsaved.length === 0) return;
        yield* voiceSessions.restoreCompletedMinutes(unsaved);
        yield* Effect.logWarning(`${String(unsaved.length)} voice minute(s) not saved, retrying on the next run`);
      }),
    }),
  ], { discard: true });
});
