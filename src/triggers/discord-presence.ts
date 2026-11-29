import { trigger } from "#/utils/trigger";
import { ActivityType } from "discord.js";
import { Effect } from "effect";

// Set the bot's initial presence when Discord is ready:
export const discordPresenceTrigger = Effect.all([
  trigger.discordEvent({
    eventName: "clientReady",
    handler: (readyClient) => Effect.gen(function* () {
      readyClient.user.setPresence({
        activities: [{ name: "Custom Status", type: ActivityType.Custom, state: "📜 Je respecte le règlement." }],
      });
      yield* Effect.logInfo(`Discord bot successfully started!! Logged in as ${readyClient.user.tag}`);
    }),
  }),
], { discard: true });
