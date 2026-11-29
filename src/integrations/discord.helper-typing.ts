import type { Scope } from "effect";
import { DiscordClient, tryDiscord } from "#/integrations/discord.client";
import { Context, Effect, Layer, RcMap, Schedule } from "effect";

export class DiscordTyping extends Context.Service<DiscordTyping, {
  /** Show the typing indicator in a channel until the scope closes, shared by concurrent replies */
  readonly keep: (channelId: string) => Effect.Effect<void, never, Scope.Scope>;
}>()("discord-agent/integrations/DiscordTyping") {
  public static readonly layer = Layer.effect(DiscordTyping, Effect.gen(function* () {
    const client = yield* DiscordClient;

    const sendTyping = (channelId: string) => Effect.gen(function* () {
      const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
      if (channel?.isSendable() !== true) return;
      yield* tryDiscord(() => channel.sendTyping());
    }).pipe(Effect.catch(() => Effect.logWarning(`[Discord channel ${channelId}] Could not send the typing indicator`)));

    // Run one typing loop per channel while at least one reply uses it, and stop it after the last one:
    const typingLoops = yield* RcMap.make({
      lookup: (channelId: string) => sendTyping(channelId).pipe(Effect.repeat(Schedule.spaced("8 seconds")), Effect.forkScoped),
    });

    return DiscordTyping.of({
      keep: (channelId) => RcMap.get(typingLoops, channelId).pipe(Effect.asVoid),
    });
  }));
}
