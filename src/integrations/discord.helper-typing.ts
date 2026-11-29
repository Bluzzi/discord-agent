import type { Scope } from "effect";
import { DiscordClient, tryDiscord } from "#/integrations/discord.client";
import { Context, Effect, FiberMap, Layer, Schedule } from "effect";

export class DiscordTyping extends Context.Service<DiscordTyping, {
  /** Show the typing indicator in a channel until the scope closes, shared by concurrent replies */
  readonly keep: (channelId: string) => Effect.Effect<void, never, Scope.Scope>;
}>()("discord-agent/integrations/DiscordTyping") {
  public static readonly layer = Layer.effect(DiscordTyping, Effect.gen(function* () {
    const client = yield* DiscordClient;
    const typingLoops = yield* FiberMap.make<string>();
    const replyCounts = new Map<string, number>();

    const sendTyping = (channelId: string) => Effect.gen(function* () {
      const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
      if (channel?.isSendable() !== true) return;
      yield* tryDiscord(() => channel.sendTyping());
    }).pipe(Effect.catch(() => Effect.logWarning(`[Discord channel ${channelId}] Could not send the typing indicator`)));

    const add = Effect.fn("DiscordTyping.add")(function* (channelId: string) {
      // Send typing immediately and refresh it while a reply is running:
      const count = (replyCounts.get(channelId) ?? 0) + 1;
      replyCounts.set(channelId, count);
      if (count > 1) return;
      yield* FiberMap.run(typingLoops, channelId, sendTyping(channelId).pipe(Effect.repeat(Schedule.spaced("8 seconds"))));
    });

    const sub = Effect.fn("DiscordTyping.sub")(function* (channelId: string) {
      // Stop refreshing when the last reply finishes:
      const count = (replyCounts.get(channelId) ?? 1) - 1;
      if (count > 0) {
        replyCounts.set(channelId, count);
        return;
      }
      replyCounts.delete(channelId);
      yield* FiberMap.remove(typingLoops, channelId);
    });

    return DiscordTyping.of({
      keep: (channelId) => Effect.acquireRelease(add(channelId), () => sub(channelId)),
    });
  }));
}
