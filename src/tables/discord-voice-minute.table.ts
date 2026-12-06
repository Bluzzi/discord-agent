import { tableDiscordChannel } from "#/tables/discord-channel.table";
import { tableDiscordGuild } from "#/tables/discord-guild.table";
import { tableDiscordMember } from "#/tables/discord-member.table";
import { sql } from "drizzle-orm";
import { boolean, foreignKey, pgTable, timestamp, unique, uuid } from "drizzle-orm/pg-core";

export const tableDiscordVoiceMinute = pgTable("discord_voice_minute", {
  id: uuid("id").primaryKey().defaultRandom(),
  guildId: uuid("guild_id").notNull().references(() => tableDiscordGuild.id),
  channelId: uuid("channel_id").notNull(),
  memberId: uuid("member_id").notNull(),

  // Voice state at the end of the minute, null for minutes recorded before these columns existed:
  muted: boolean("muted"),
  deafened: boolean("deafened"),
  speaking: boolean("speaking"),

  createdAt: timestamp("created_at", { precision: 0 })
    .notNull()
    .default(sql`date_trunc('second', statement_timestamp() at time zone 'UTC')`),
}, (table) => [
  foreignKey({
    name: "discord_voice_minute_channel_fk",
    columns: [table.channelId, table.guildId],
    foreignColumns: [tableDiscordChannel.id, tableDiscordChannel.guildId],
  }),
  foreignKey({
    name: "discord_voice_minute_member_fk",
    columns: [table.memberId, table.guildId],
    foreignColumns: [tableDiscordMember.id, tableDiscordMember.guildId],
  }),
  unique().on(table.memberId, table.createdAt),
]);
