import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { tableDiscordMember } from "#/tables/discord-member.table";
import { trigger } from "#/utils/trigger";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";

export const userUpdateTrigger = trigger.discordEvent({
  eventName: "userUpdate",
  handler: (_oldUser, user) => Effect.gen(function* () {
    // Refresh global profile fields for every stored membership of this user:
    const postgres = yield* Postgres;
    const userName = user.globalName;
    const userTag = user.username;
    const userProfilePicture = user.avatarURL();
    yield* tryPostgres(() => postgres.update(tableDiscordMember).set({ userName, userTag, userProfilePicture }).where(and(
      eq(tableDiscordMember.userId, user.id),
      sql`(${tableDiscordMember.userName}, ${tableDiscordMember.userTag}, ${tableDiscordMember.userProfilePicture})
        is distinct from (${userName}::text, ${userTag}::text, ${userProfilePicture}::text)`,
    )));
  }),
});
