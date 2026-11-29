import type { GuildMember } from "discord.js";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { setChangedColumns } from "#/integrations/postgres.helper-timestamps";
import { tableDiscordMember } from "#/tables/discord-member.table";
import { Effect } from "effect";

/** Save the current profile of guild members, 500 per query, and return their row IDs by user ID */
export const saveDiscordMembers = Effect.fn("saveDiscordMembers")(function* (guildId: string, members: readonly GuildMember[]) {
  const postgres = yield* Postgres;
  const memberIds = new Map<string, string>();
  for (let index = 0; index < members.length; index += 500) {
    const rows = yield* tryPostgres(() => postgres.insert(tableDiscordMember).values(members.slice(index, index + 500).map((member) => ({
      guildId,
      userId: member.id,
      memberName: member.nickname,
      userName: member.user.globalName,
      userTag: member.user.username,
      userProfilePicture: member.user.avatarURL(),
      memberType: member.user.bot ? "bot" as const : "human" as const,
    }))).onConflictDoUpdate({
      target: [tableDiscordMember.guildId, tableDiscordMember.userId],
      set: setChangedColumns(tableDiscordMember.updatedAt, {
        memberName: tableDiscordMember.memberName,
        userName: tableDiscordMember.userName,
        userTag: tableDiscordMember.userTag,
        userProfilePicture: tableDiscordMember.userProfilePicture,
        memberType: tableDiscordMember.memberType,
      }),
    }).returning({ id: tableDiscordMember.id, userId: tableDiscordMember.userId }));
    for (const row of rows) memberIds.set(row.userId, row.id);
  }
  return memberIds;
});
