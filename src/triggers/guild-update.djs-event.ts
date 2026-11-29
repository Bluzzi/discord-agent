import { saveDiscordGuild } from "#/tables/discord-guild.helper";
import { trigger } from "#/utils/trigger";
import { Effect } from "effect";

export const guildUpdateTrigger = trigger.discordEvent({
  eventName: "guildUpdate",
  handler: (oldGuild, guild) => Effect.gen(function* () {
    if (oldGuild.name === guild.name) return;
    yield* saveDiscordGuild(guild);
  }),
});
