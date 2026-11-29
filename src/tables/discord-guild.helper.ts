import type { Guild } from "discord.js";
import { Postgres, PostgresError, tryPostgres } from "#/integrations/postgres.client";
import { setChangedColumns } from "#/integrations/postgres.helper-timestamps";
import { tableDiscordGuild } from "#/tables/discord-guild.table";
import { Effect } from "effect";

/** Save a guild's current metadata and return its row ID */
export const saveDiscordGuild = Effect.fn("saveDiscordGuild")(function* (guild: Guild) {
  const postgres = yield* Postgres;
  const [row] = yield* tryPostgres(() => postgres.insert(tableDiscordGuild)
    .values({ guildId: guild.id, guildName: guild.name })
    .onConflictDoUpdate({
      target: tableDiscordGuild.guildId,
      set: setChangedColumns(tableDiscordGuild.updatedAt, { guildName: tableDiscordGuild.guildName }),
    }).returning({ id: tableDiscordGuild.id }));
  if (row === undefined) return yield* new PostgresError({ cause: new Error("Guild upsert returned no row") });
  return row.id;
});
