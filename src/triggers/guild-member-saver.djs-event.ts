import type { GuildMember, PartialGuildMember } from "discord.js";
import { saveDiscordGuild } from "#/tables/discord-guild.helper";
import { saveDiscordMembers } from "#/tables/discord-member.helper";
import { trigger } from "#/utils/trigger";
import { Effect } from "effect";

const saveMember = Effect.fn("saveMember")(function* (member: GuildMember | PartialGuildMember) {
  if (member.partial) return;
  // Seed the guild if the member arrives before the startup inventory, then save the member's profile:
  const guildId = yield* saveDiscordGuild(member.guild);
  yield* saveDiscordMembers(guildId, [member]);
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
