import type { Guild } from "discord.js";
import { Postgres, PostgresError, tryPostgres } from "#/integrations/postgres.client";
import { tableDiscordGuild } from "#/tables/discord-guild.table";
import { sql } from "drizzle-orm";
import { Effect } from "effect";

export const ensureDiscordGuild = Effect.fn("ensureDiscordGuild")(function* (guild: Guild) {
  // Seed the guild and keep its metadata if it already exists:
  const postgres = yield* Postgres;
  const [row] = yield* tryPostgres(() => postgres.insert(tableDiscordGuild)
    .values({ guildId: guild.id, guildName: guild.name })
    .onConflictDoUpdate({
      target: tableDiscordGuild.guildId,
      set: { updatedAt: sql`${tableDiscordGuild.updatedAt}` },
    }).returning({ id: tableDiscordGuild.id }));
  if (row === undefined) return yield* new PostgresError({ cause: new Error("Guild upsert returned no row") });
  return row.id;
});
