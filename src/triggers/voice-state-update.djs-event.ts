import { DiscordVoiceSessions } from "#/integrations/discord.helper-voice";
import { trigger } from "#/utils/trigger";
import { Effect } from "effect";

export const voiceStateUpdateTrigger = Effect.gen(function* () {
  const voiceSessions = yield* DiscordVoiceSessions;

  // Track joins and leaves, and stop counting while the bot cannot observe a guild:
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
  ], { discard: true });
});
