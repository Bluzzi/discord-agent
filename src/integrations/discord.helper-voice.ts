import type { Guild, VoiceState } from "discord.js";
import { DiscordClient } from "#/integrations/discord.client";
import { Clock, Context, DateTime, Effect, Layer } from "effect";

const minuteInMs = 60_000;

type VoiceSession = { channelId: string; nextMinuteAt: number };
type CompletedVoiceMinute = { guild: Guild; userId: string; channelId: string; muted: boolean; deafened: boolean; completedAt: Date };

// Read a monotonic time in milliseconds so wall clock changes never alter a session:
const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n));

// Record when a minute is credited, to the second, so a minute saved later keeps its time:
const currentSecond = Effect.map(DateTime.now, (now) => DateTime.toDateUtc(DateTime.startOf(now, "second")));

export class DiscordVoiceSessions extends Context.Service<DiscordVoiceSessions, {
  /** Start timing the members already in voice in a guild that is not tracked yet */
  readonly seedGuild: (guild: Guild) => Effect.Effect<void>;
  /** Stop timing a guild the bot left or can no longer observe */
  readonly forgetGuild: (guildId: string) => Effect.Effect<void>;
  /** Stop timing the guilds of a shard while it cannot observe joins and leaves */
  readonly disconnectShard: (shardId: number) => Effect.Effect<void>;
  /** Resume timing the guilds of a shard once it observes voice events again */
  readonly connectShard: (shardId: number) => Effect.Effect<void>;
  /** Apply a member joining, leaving or switching voice channels */
  readonly update: (oldState: VoiceState, state: VoiceState) => Effect.Effect<void>;
  /** Return and forget every voice minute completed since the previous call */
  readonly takeCompletedMinutes: Effect.Effect<CompletedVoiceMinute[]>;
  /** Return minutes that could not be saved, so the next call includes them again */
  readonly restoreCompletedMinutes: (minutes: readonly CompletedVoiceMinute[]) => Effect.Effect<void>;
}>()("discord-agent/integrations/DiscordVoiceSessions") {
  public static readonly layer = Layer.effect(DiscordVoiceSessions, Effect.gen(function* () {
    const client = yield* DiscordClient;
    const disconnectedShards = new Set<number>();
    const guildSessions = new Map<string, Map<string, VoiceSession>>();
    const completedMinutes: CompletedVoiceMinute[] = [];

    const seedGuild = Effect.fnUntraced(function* (guild: Guild) {
      // Start timing members already in voice without assuming when they joined:
      if (!guild.available || disconnectedShards.has(guild.shardId) || guildSessions.has(guild.id)) return;
      const nextMinuteAt = (yield* monotonicMillis) + minuteInMs;
      const sessions = new Map<string, VoiceSession>();
      for (const state of guild.voiceStates.cache.values()) {
        if (state.channelId !== null) sessions.set(state.id, { channelId: state.channelId, nextMinuteAt });
      }
      guildSessions.set(guild.id, sessions);
    });

    const forgetGuild = (guildId: string) => Effect.sync(() => {
      guildSessions.delete(guildId);
    });

    const disconnectShard = (shardId: number) => Effect.sync(() => {
      // Never count time when the bot cannot observe joins and leaves:
      disconnectedShards.add(shardId);
      for (const guild of client.guilds.cache.values()) {
        if (guild.shardId === shardId) guildSessions.delete(guild.id);
      }
    });

    const connectShard = Effect.fnUntraced(function* (shardId: number) {
      disconnectedShards.delete(shardId);
      for (const guild of client.guilds.cache.values()) {
        if (guild.shardId === shardId) yield* seedGuild(guild);
      }
    });

    const update = Effect.fnUntraced(function* (oldState: VoiceState, state: VoiceState) {
      // Count time in one channel; toggling mute, camera or streaming does not reset it:
      const { channelId, guild, id } = state;
      if (oldState.channelId === channelId || !guild.available || disconnectedShards.has(guild.shardId)) return;
      yield* seedGuild(guild);
      const sessions = guildSessions.get(guild.id);
      if (sessions === undefined) return;
      const previousSession = sessions.get(id);
      const now = yield* monotonicMillis;
      if (channelId === null) sessions.delete(id);
      if (channelId !== null) sessions.set(id, { channelId, nextMinuteAt: now + minuteInMs });

      // Credit a full minute completed just before the member left or switched channels, with the voice state they had in it:
      if (previousSession !== undefined && previousSession.nextMinuteAt <= now) {
        completedMinutes.push({
          guild,
          userId: id,
          channelId: previousSession.channelId,
          muted: oldState.mute === true,
          deafened: oldState.deaf === true,
          completedAt: yield* currentSecond,
        });
      }
    });

    const takeCompletedMinutes = Effect.gen(function* () {
      // Include minutes completed just before a member left or switched channels:
      const completed = completedMinutes.splice(0);
      const now = yield* monotonicMillis;
      const completedAt = yield* currentSecond;
      for (const [guildId, sessions] of guildSessions) {
        const guild = client.guilds.cache.get(guildId);
        if (guild?.available !== true) continue;
        for (const [userId, session] of sessions) {
          if (session.nextMinuteAt > now) continue;
          session.nextMinuteAt += minuteInMs;
          const voiceState = guild.voiceStates.cache.get(userId);
          completed.push({
            guild,
            userId,
            channelId: session.channelId,
            muted: voiceState?.mute === true,
            deafened: voiceState?.deaf === true,
            completedAt,
          });
        }
      }
      return completed;
    });

    const restoreCompletedMinutes = (minutes: readonly CompletedVoiceMinute[]) => Effect.sync(() => {
      completedMinutes.push(...minutes);
    });

    return DiscordVoiceSessions.of({ seedGuild, forgetGuild, disconnectShard, connectShard, update, takeCompletedMinutes, restoreCompletedMinutes });
  }));
}
