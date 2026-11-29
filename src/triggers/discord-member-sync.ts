import type { GuildMember, PartialGuildMember } from "discord.js";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { saveDiscordGuild } from "#/tables/discord-guild.helper";
import { saveDiscordMembers } from "#/tables/discord-member.helper";
import { tableDiscordMember } from "#/tables/discord-member.table";
import { trigger } from "#/utils/trigger";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";

const saveMember = Effect.fn("saveMember")(function* (member: GuildMember | PartialGuildMember) {
  if (member.partial) return;
  // Seed the guild if the member arrives before the startup inventory, then save the member's profile:
  const guildId = yield* saveDiscordGuild(member.guild);
  yield* saveDiscordMembers(guildId, [member]);
});

export const discordMemberSyncTrigger = Effect.all([
  trigger.discordEvent({ eventName: "guildMemberAdd", handler: saveMember }),
  trigger.discordEvent({ eventName: "guildMemberAvailable", handler: saveMember }),
  trigger.discordEvent({
    eventName: "guildMemberUpdate",
    handler: (oldMember, member) => Effect.gen(function* () {
      if (!oldMember.partial && oldMember.nickname === member.nickname) return;
      yield* saveMember(member);
    }),
  }),
  trigger.discordEvent({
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
  }),
], { discard: true });
