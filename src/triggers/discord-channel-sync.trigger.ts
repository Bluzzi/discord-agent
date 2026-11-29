import type { GuildBasedChannel } from "discord.js";
import { saveDiscordCategories } from "#/tables/discord-category.helper";
import { saveDiscordChannels } from "#/tables/discord-channel.helper";
import { saveDiscordGuild } from "#/tables/discord-guild.helper";
import { trigger } from "#/utils/trigger";
import { ChannelType } from "discord.js";
import { Effect } from "effect";

const saveChannelMetadata = Effect.fn("saveChannelMetadata")(function* (channel: GuildBasedChannel) {
  // Seed the guild if the channel event arrives before the startup inventory:
  const guildId = yield* saveDiscordGuild(channel.guild);

  // A category has its own row; a thread does not have a direct category:
  if (channel.type === ChannelType.GuildCategory) {
    yield* saveDiscordCategories(guildId, [channel]);
    return;
  }
  const category = channel.isThread() ? null : channel.parent;
  const categoryIds = yield* saveDiscordCategories(guildId, category === null ? [] : [category]);
  yield* saveDiscordChannels(guildId, [channel], categoryIds);
});

export const channelMetadataSaverTrigger = Effect.all([
  trigger.discordEvent({ eventName: "channelCreate", handler: saveChannelMetadata }),
  trigger.discordEvent({ eventName: "threadCreate", handler: saveChannelMetadata }),
  trigger.discordEvent({
    eventName: "channelUpdate",
    handler: (oldChannel, channel) => Effect.gen(function* () {
      if (channel.isDMBased()) return;
      if ("guild" in oldChannel && oldChannel.name === channel.name && oldChannel.type === channel.type && oldChannel.parentId === channel.parentId) return;
      yield* saveChannelMetadata(channel);
    }),
  }),
  trigger.discordEvent({
    eventName: "threadUpdate",
    handler: (oldThread, thread) => Effect.gen(function* () {
      if (oldThread.name !== thread.name || oldThread.type !== thread.type) yield* saveChannelMetadata(thread);
    }),
  }),
  trigger.discordEvent({
    eventName: "threadListSync",
    handler: (threads) => Effect.gen(function* () {
      for (const thread of threads.values()) yield* saveChannelMetadata(thread);
    }),
  }),
], { discard: true });
