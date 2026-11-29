import type { CategoryChannel, Guild, GuildBasedChannel } from "discord.js";
import { tryDiscord } from "#/integrations/discord.client";
import { saveDiscordCategories } from "#/tables/discord-category.helper";
import { saveDiscordChannels } from "#/tables/discord-channel.helper";
import { saveDiscordGuild } from "#/tables/discord-guild.helper";
import { saveDiscordMembers } from "#/tables/discord-member.helper";
import { trigger } from "#/utils/trigger";
import { ChannelType } from "discord.js";
import { Effect } from "effect";

export const discordGuildSyncTrigger = Effect.gen(function* () {
  // Take one inventory per guild, even if startup and availability events overlap:
  const syncingGuilds = new Set<string>();

  const syncGuildInventory = Effect.fn("syncGuildInventory")(function* (guild: Guild) {
    if (!guild.available || syncingGuilds.has(guild.id)) return;
    syncingGuilds.add(guild.id);

    yield* Effect.gen(function* () {
      const guildId = yield* saveDiscordGuild(guild);

      // Save categories before their channels and threads:
      const cachedChannels = [...guild.channels.cache.values()];
      const categories = cachedChannels.filter((channel): channel is CategoryChannel => channel.type === ChannelType.GuildCategory);
      const channels = cachedChannels.filter((channel): channel is Exclude<GuildBasedChannel, CategoryChannel> => channel.type !== ChannelType.GuildCategory);
      const categoryIds = yield* saveDiscordCategories(guildId, categories);
      yield* saveDiscordChannels(guildId, channels, categoryIds);

      // Fetch the full member list, including members not already cached:
      const members = yield* tryDiscord(() => guild.members.fetch());
      yield* saveDiscordMembers(guildId, [...members.values()]);
    }).pipe(Effect.ensuring(Effect.sync(() => {
      syncingGuilds.delete(guild.id);
    })));
  });

  // Sync every guild at startup and each guild that joins or becomes available:
  yield* Effect.all([
    trigger.discordEvent({
      eventName: "clientReady",
      handler: (client) => Effect.forEach(client.guilds.cache.values(), syncGuildInventory, { concurrency: "unbounded", discard: true }),
    }),
    trigger.discordEvent({ eventName: "guildCreate", handler: syncGuildInventory }),
    trigger.discordEvent({
      eventName: "guildAvailable",
      handler: (guild) => guild.client.isReady() ? syncGuildInventory(guild) : Effect.void,
    }),

    // Save a renamed guild:
    trigger.discordEvent({
      eventName: "guildUpdate",
      handler: (oldGuild, guild) => Effect.gen(function* () {
        if (oldGuild.name === guild.name) return;
        yield* saveDiscordGuild(guild);
      }),
    }),
  ], { discard: true });
});
