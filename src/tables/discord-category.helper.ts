import type { CategoryChannel } from "discord.js";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { setChangedColumns } from "#/integrations/postgres.helper-timestamps";
import { tableDiscordCategory } from "#/tables/discord-category.table";
import { Effect } from "effect";

/** Save the current metadata of a guild's categories and return their row IDs by Discord ID */
export const saveDiscordCategories = Effect.fn("saveDiscordCategories")(function* (guildId: string, categories: readonly CategoryChannel[]) {
  if (categories.length === 0) return new Map<string, string>();
  const postgres = yield* Postgres;
  const rows = yield* tryPostgres(() => postgres.insert(tableDiscordCategory)
    .values(categories.map((category) => ({ guildId, categoryId: category.id, categoryName: category.name })))
    .onConflictDoUpdate({
      target: tableDiscordCategory.categoryId,
      set: setChangedColumns(tableDiscordCategory.updatedAt, { categoryName: tableDiscordCategory.categoryName }),
    }).returning({ id: tableDiscordCategory.id, categoryId: tableDiscordCategory.categoryId }));
  return new Map(rows.map((row) => [row.categoryId, row.id]));
});
