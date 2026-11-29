import type { GuildMember, PartialGuildMember } from "discord.js";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { ensureDiscordGuild } from "#/tables/discord-guild.helper";
import { getDiscordMemberMetadata } from "#/tables/discord-member.helper";
import { tableDiscordMember } from "#/tables/discord-member.table";
import { trigger } from "#/utils/trigger";
import { sql } from "drizzle-orm";
import { Effect } from "effect";

const saveMember = Effect.fn("saveMember")(function* (member: GuildMember | PartialGuildMember) {
  if (member.partial) return;
  // Seed the guild if the member arrives before the startup inventory:
  const postgres = yield* Postgres;
  const guildId = yield* ensureDiscordGuild(member.guild);

  // Save the server nickname and the member's profile:
  const metadata = getDiscordMemberMetadata(member);
  yield* tryPostgres(() => postgres.insert(tableDiscordMember)
    .values({ guildId, userId: member.id, ...metadata })
    .onConflictDoUpdate({
      target: [tableDiscordMember.guildId, tableDiscordMember.userId],
      set: metadata,
      setWhere: sql`(${tableDiscordMember.memberName}, ${tableDiscordMember.userName}, ${tableDiscordMember.userTag}, ${tableDiscordMember.userProfilePicture}, ${tableDiscordMember.memberType})
        is distinct from (excluded.member_name, excluded.user_name, excluded.user_tag, excluded.user_profile_picture, excluded.member_type)`,
    }));
});

export const guildMemberSaverTrigger = Effect.all([
  trigger.discordEvent({ eventName: "guildMemberAdd", handler: saveMember }),
  trigger.discordEvent({ eventName: "guildMemberAvailable", handler: saveMember }),
  trigger.discordEvent({
    eventName: "guildMemberUpdate",
    handler: (oldMember, member) => Effect.gen(function* () {
      if (!oldMember.partial && oldMember.nickname === member.nickname) return;
      yield* saveMember(member);
    }),
  }),
], { discard: true });
