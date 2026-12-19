import { DiscordClient, tryDiscord } from "#/integrations/discord.client";
import { trigger } from "#/utils/trigger";
import { Effect, Random } from "effect";
import { join } from "node:path";

const avatarFiles = ["wink.png", "surprised.png", "smile.png", "laugh.png", "cute.png"] as const;

export const discordAvatarTrigger = Effect.all([
  // Replace the bot's avatar with a random image every 10 minutes:
  trigger.cron({
    cronName: "discord-avatar",
    cronPattern: "*/10 * * * *",
    triggerAtStartup: false,
    handler: Effect.gen(function* () {
      const { user } = yield* DiscordClient;
      if (user === null) return;

      const avatarFile = yield* Random.choice(avatarFiles);
      yield* tryDiscord(() => user.setAvatar(join(process.cwd(), "assets", "avatars", avatarFile)));
    }),
  }),
], { discard: true });
