import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { tableDiscordGuild } from "#/tables/discord-guild.table";
import { trigger } from "#/utils/trigger";
import { sql } from "drizzle-orm";
import { Effect } from "effect";

export const guildUpdateTrigger = trigger.discordEvent({
  eventName: "guildUpdate",
  handler: (oldGuild, guild) => Effect.gen(function* () {
    if (oldGuild.name === guild.name) return;
    const postgres = yield* Postgres;
    yield* tryPostgres(() => postgres.insert(tableDiscordGuild).values({ guildId: guild.id, guildName: guild.name })
      .onConflictDoUpdate({
        target: tableDiscordGuild.guildId,
        set: { guildName: guild.name },
        setWhere: sql`${tableDiscordGuild.guildName} is distinct from excluded.guild_name`,
      }));
  }),
});
