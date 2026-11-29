import type { CategoryChannel, GuildBasedChannel, GuildMember } from "discord.js";
import { Postgres, PostgresError, tryPostgres } from "#/integrations/postgres.client";
import { setChangedColumns } from "#/integrations/postgres.helper-timestamps";
import { saveDiscordCategories } from "#/tables/discord-category.helper";
import { tableDiscordChannel } from "#/tables/discord-channel.table";
import { saveDiscordGuild } from "#/tables/discord-guild.helper";
import { saveDiscordMembers } from "#/tables/discord-member.helper";
import { ChannelType } from "discord.js";
import { Effect } from "effect";

/** Save the current metadata of channels and threads, 500 per query, and return their row IDs by Discord ID */
export const saveDiscordChannels = Effect.fn("saveDiscordChannels")(function* (
  guildId: string,
  channels: readonly Exclude<GuildBasedChannel, CategoryChannel>[],
  categoryIds: ReadonlyMap<string, string>,
) {
  const postgres = yield* Postgres;
  const channelIds = new Map<string, string>();
  for (let index = 0; index < channels.length; index += 500) {
    // A thread has no direct category:
    const rows = yield* tryPostgres(() => postgres.insert(tableDiscordChannel).values(channels.slice(index, index + 500).map((channel) => ({
      guildId,
      categoryId: channel.isThread() || channel.parentId === null ? null : categoryIds.get(channel.parentId) ?? null,
      channelId: channel.id,
      channelName: channel.name,
      channelType: ChannelType[channel.type],
    }))).onConflictDoUpdate({
      target: tableDiscordChannel.channelId,
      set: setChangedColumns(tableDiscordChannel.updatedAt, {
        categoryId: tableDiscordChannel.categoryId,
        channelName: tableDiscordChannel.channelName,
        channelType: tableDiscordChannel.channelType,
      }),
    }).returning({ id: tableDiscordChannel.id, channelId: tableDiscordChannel.channelId }));
    for (const row of rows) channelIds.set(row.channelId, row.id);
  }
  return channelIds;
});

/** Save the guild, category, channel and member referenced by a message or a voice minute, and return their row IDs */
export const ensureDiscordChannelAndMember = Effect.fn("ensureDiscordChannelAndMember")(function* (channel: Exclude<GuildBasedChannel, CategoryChannel>, member: GuildMember) {
  // Save parent rows before their dependents:
  const guildId = yield* saveDiscordGuild(channel.guild);
  const category = channel.isThread() ? null : channel.parent;
  const categoryIds = yield* saveDiscordCategories(guildId, category === null ? [] : [category]);

  // Resolve both references:
  const [channelIds, memberIds] = yield* Effect.all([
    saveDiscordChannels(guildId, [channel], categoryIds),
    saveDiscordMembers(guildId, [member]),
  ], { concurrency: "unbounded" });
  const channelId = channelIds.get(channel.id);
  const memberId = memberIds.get(member.id);
  if (channelId === undefined || memberId === undefined) return yield* new PostgresError({ cause: new Error("Channel or member upsert returned no row") });
  return { guildId, channelId, memberId };
});
