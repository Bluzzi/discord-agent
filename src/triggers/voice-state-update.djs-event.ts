import type { Guild } from "discord.js";
import { DiscordClient } from "#/integrations/discord.client";
import { trigger } from "#/utils/trigger";
import { Effect } from "effect";
import { performance } from "node:perf_hooks";

export const minuteInMs = 60_000;
const disconnectedShards = new Set<number>();
export const guildSessions = new Map<string, Map<string, { channelId: string; nextMinuteAt: number }>>();
export const completedVoiceMinutes: { guild: Guild; userId: string; channelId: string }[] = [];

const seedVoiceSessions = (guild: Guild) => {
  // Start timing members already in voice without assuming when they joined:
  if (!guild.available || disconnectedShards.has(guild.shardId) || guildSessions.has(guild.id)) return;
  const nextMinuteAt = performance.now() + minuteInMs;
  const sessions = new Map<string, { channelId: string; nextMinuteAt: number }>();
  for (const state of guild.voiceStates.cache.values()) {
    if (state.channelId !== null) sessions.set(state.id, { channelId: state.channelId, nextMinuteAt });
  }
  guildSessions.set(guild.id, sessions);
};

const clearShardSessions = (shardId: number) => Effect.gen(function* () {
  // Never count time when the bot cannot observe joins and leaves:
  const client = yield* DiscordClient;
  disconnectedShards.add(shardId);
  for (const guild of client.guilds.cache.values()) {
    if (guild.shardId === shardId) guildSessions.delete(guild.id);
  }
});

const seedShardSessions = (shardId: number) => Effect.gen(function* () {
  const client = yield* DiscordClient;
  disconnectedShards.delete(shardId);
  for (const guild of client.guilds.cache.values()) {
    if (guild.shardId === shardId) seedVoiceSessions(guild);
  }
});

export const voiceStateUpdateTrigger = Effect.all([
  trigger.discordEvent({
    eventName: "voiceStateUpdate",
    handler: (oldState, state) => Effect.sync(() => {
      // Count time in one channel; toggling mute, camera or streaming does not reset it:
      const { channelId, guild, id } = state;
      if (oldState.channelId === channelId || !guild.available || disconnectedShards.has(guild.shardId)) return;
      seedVoiceSessions(guild);
      const sessions = guildSessions.get(guild.id)!;
      const previousSession = sessions.get(id);
      const now = performance.now();
      if (channelId === null) sessions.delete(id);
      if (channelId !== null) sessions.set(id, { channelId, nextMinuteAt: now + minuteInMs });

      // Credit a full minute completed just before the member left or switched channels:
      if (previousSession !== undefined && previousSession.nextMinuteAt <= now) {
        completedVoiceMinutes.push({ guild, userId: id, channelId: previousSession.channelId });
      }
    }),
  }),
  trigger.discordEvent({ eventName: "guildCreate", handler: (guild) => Effect.sync(() => seedVoiceSessions(guild)) }),
  trigger.discordEvent({ eventName: "guildAvailable", handler: (guild) => Effect.sync(() => seedVoiceSessions(guild)) }),
  trigger.discordEvent({ eventName: "guildDelete", handler: (guild) => Effect.sync(() => guildSessions.delete(guild.id)) }),
  trigger.discordEvent({ eventName: "guildUnavailable", handler: (guild) => Effect.sync(() => guildSessions.delete(guild.id)) }),
  trigger.discordEvent({ eventName: "shardReconnecting", handler: clearShardSessions }),
  trigger.discordEvent({ eventName: "shardDisconnect", handler: (_event, shardId) => clearShardSessions(shardId) }),
  trigger.discordEvent({ eventName: "shardReady", handler: seedShardSessions }),
  trigger.discordEvent({ eventName: "shardResume", handler: seedShardSessions }),
], { discard: true });
