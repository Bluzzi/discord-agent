import type { Client, Guild, VoiceState } from "discord.js";
import { assert, describe, it } from "@effect/vitest";
import { DiscordClient } from "#/integrations/discord.client";
import { DiscordVoiceSessions } from "#/integrations/discord.helper-voice";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

// Build the minimum guild and voice state shapes read by the voice sessions:
const voiceStates = new Map<string, { id: string; channelId: string | null; mute?: boolean; deaf?: boolean }>();
const guild = { id: "guild", available: true, shardId: 0, voiceStates: { cache: voiceStates } } as unknown as Guild;
const client = { guilds: { cache: new Map([[guild.id, guild]]) } } as unknown as Client;
const state = (id: string, channelId: string | null, voice: { mute?: boolean; deaf?: boolean } = {}) => ({ id, channelId, guild, ...voice }) as unknown as VoiceState;

const testLayer = DiscordVoiceSessions.layer.pipe(Layer.provide(Layer.succeed(DiscordClient, client)));
const minutesOf = (minutes: readonly { userId: string; channelId: string }[]) => minutes.map(({ userId, channelId }) => `${userId}@${channelId}`);

describe("DiscordVoiceSessions", () => {
  it.effect("credits each full minute in a channel", () => Effect.gen(function* () {
    const sessions = yield* DiscordVoiceSessions;
    voiceStates.clear();
    yield* sessions.seedGuild(guild);
    yield* sessions.update(state("alice", null), state("alice", "general"));

    yield* TestClock.adjust("59 seconds");
    assert.deepStrictEqual(yield* sessions.takeCompletedMinutes, []);
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(minutesOf(yield* sessions.takeCompletedMinutes), ["alice@general"]);
    yield* TestClock.adjust("60 seconds");
    assert.deepStrictEqual(minutesOf(yield* sessions.takeCompletedMinutes), ["alice@general"]);
  }).pipe(Effect.provide(testLayer)));

  it.effect("credits a minute completed just before leaving, and none for a partial one", () => Effect.gen(function* () {
    const sessions = yield* DiscordVoiceSessions;
    voiceStates.clear();
    yield* sessions.seedGuild(guild);
    yield* sessions.update(state("alice", null), state("alice", "general"));
    yield* sessions.update(state("bob", null), state("bob", "general"));

    yield* TestClock.adjust("70 seconds");
    yield* sessions.update(state("alice", "general"), state("alice", null));
    assert.deepStrictEqual(minutesOf(yield* sessions.takeCompletedMinutes), ["alice@general", "bob@general"]);

    yield* TestClock.adjust("30 seconds");
    yield* sessions.update(state("bob", "general"), state("bob", null));
    assert.deepStrictEqual(yield* sessions.takeCompletedMinutes, []);
  }).pipe(Effect.provide(testLayer)));

  it.effect("restarts the minute when switching channels, not when toggling mute", () => Effect.gen(function* () {
    const sessions = yield* DiscordVoiceSessions;
    voiceStates.clear();
    yield* sessions.seedGuild(guild);
    yield* sessions.update(state("alice", null), state("alice", "general"));

    // A mute keeps the same channel ID:
    yield* TestClock.adjust("30 seconds");
    yield* sessions.update(state("alice", "general"), state("alice", "general"));
    yield* TestClock.adjust("30 seconds");
    assert.deepStrictEqual(minutesOf(yield* sessions.takeCompletedMinutes), ["alice@general"]);

    yield* TestClock.adjust("30 seconds");
    yield* sessions.update(state("alice", "general"), state("alice", "gaming"));
    yield* TestClock.adjust("30 seconds");
    assert.deepStrictEqual(yield* sessions.takeCompletedMinutes, []);
    yield* TestClock.adjust("30 seconds");
    assert.deepStrictEqual(minutesOf(yield* sessions.takeCompletedMinutes), ["alice@gaming"]);
  }).pipe(Effect.provide(testLayer)));

  it.effect("records whether the member is muted or deafened at the end of the minute", () => Effect.gen(function* () {
    const sessions = yield* DiscordVoiceSessions;
    voiceStates.clear();
    yield* sessions.seedGuild(guild);
    yield* sessions.update(state("alice", null), state("alice", "general"));
    yield* sessions.update(state("bob", null), state("bob", "general"));

    // Read the current voice state for a minute still in progress:
    voiceStates.set("alice", { id: "alice", channelId: "general", mute: true });
    yield* TestClock.adjust("60 seconds");
    const [alice] = yield* sessions.takeCompletedMinutes;
    assert.deepStrictEqual([alice?.muted, alice?.deafened], [true, false]);

    // Read the last voice state for a minute completed just before leaving:
    yield* TestClock.adjust("70 seconds");
    yield* sessions.update(state("bob", "general", { mute: true, deaf: true }), state("bob", null));
    const bob = (yield* sessions.takeCompletedMinutes).find((minute) => minute.userId === "bob");
    assert.deepStrictEqual([bob?.muted, bob?.deafened], [true, true]);
  }).pipe(Effect.provide(testLayer)));

  it.effect("returns restored minutes with their original completion time", () => Effect.gen(function* () {
    const sessions = yield* DiscordVoiceSessions;
    voiceStates.clear();
    yield* sessions.seedGuild(guild);
    yield* sessions.update(state("alice", null), state("alice", "general"));

    yield* TestClock.adjust("60 seconds");
    const completed = yield* sessions.takeCompletedMinutes;
    yield* sessions.restoreCompletedMinutes(completed);
    yield* TestClock.adjust("10 seconds");
    const retried = yield* sessions.takeCompletedMinutes;
    assert.deepStrictEqual(minutesOf(retried), ["alice@general"]);
    assert.deepStrictEqual(retried[0]?.completedAt, completed[0]?.completedAt);
  }).pipe(Effect.provide(testLayer)));

  it.effect("stops counting while the shard is disconnected and reseeds members on reconnect", () => Effect.gen(function* () {
    const sessions = yield* DiscordVoiceSessions;
    voiceStates.clear();
    yield* sessions.seedGuild(guild);
    yield* sessions.update(state("alice", null), state("alice", "general"));

    yield* TestClock.adjust("30 seconds");
    yield* sessions.disconnectShard(0);
    yield* TestClock.adjust("5 minutes");
    assert.deepStrictEqual(yield* sessions.takeCompletedMinutes, []);

    // Members already in voice start a new minute when the shard reconnects:
    voiceStates.set("alice", { id: "alice", channelId: "general" });
    yield* sessions.connectShard(0);
    yield* TestClock.adjust("59 seconds");
    assert.deepStrictEqual(yield* sessions.takeCompletedMinutes, []);
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(minutesOf(yield* sessions.takeCompletedMinutes), ["alice@general"]);
  }).pipe(Effect.provide(testLayer)));
});
