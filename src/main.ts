import { NodeRuntime } from "@effect/platform-node";
import { AiModel } from "#/integrations/ai-sdk.client";
import { DiscordClient, tryDiscord } from "#/integrations/discord.client";
import { DiscordTyping } from "#/integrations/discord.helper-typing";
import { DiscordVoiceSessions } from "#/integrations/discord.helper-voice";
import { ExaClient } from "#/integrations/exa.client";
import { Github } from "#/integrations/github.client";
import { OpenRouterSdk } from "#/integrations/openrouter.client";
import { OpenRouterPricing } from "#/integrations/openrouter.helper-pricing";
import { OpenRouterQuota } from "#/integrations/openrouter.helper-quota";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { Railway } from "#/integrations/railway.client";
import { channelMetadataSaverTrigger } from "#/triggers/channel-metadata-saver.djs-event";
import { discordVoiceMinuteCron } from "#/triggers/discord-voice-minute.cron";
import { guildInventorySyncTrigger } from "#/triggers/guild-inventory-sync.djs-event";
import { guildMemberSaverTrigger } from "#/triggers/guild-member-saver.djs-event";
import { guildUpdateTrigger } from "#/triggers/guild-update.djs-event";
import { interactionCreateTrigger } from "#/triggers/interaction-create.djs-event";
import { messageCreateTrigger } from "#/triggers/message-create.djs-event";
import { messageUpdateTrigger } from "#/triggers/message-update.djs-event";
import { newMessageSaverTrigger } from "#/triggers/new-message-saver.djs-event";
import { openRouterQuotaCron } from "#/triggers/openrouter-quota.cron";
import { userUpdateTrigger } from "#/triggers/user-update.djs-event";
import { voiceStateUpdateTrigger } from "#/triggers/voice-state-update.djs-event";
import { env } from "#/utils/env";
import { loggerLayer } from "#/utils/logger";
import { trigger, Triggers } from "#/utils/trigger";
import { ActivityType } from "discord.js";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Cause, Config, Effect, Layer, Redacted } from "effect";
import { join } from "node:path";

// Uncaught exception handler (outside any Effect fiber):
process.on("uncaughtException", (error, origin) => {
  Effect.runSync(Effect.logError(`Process Exception: ${origin}`, error).pipe(Effect.provide(loggerLayer)));
  process.exit(1);
});

const main = Effect.gen(function* () {
  // Apply database migrations:
  const DISCORD_BOT_TOKEN = yield* env.DISCORD_BOT_TOKEN;
  const postgres = yield* Postgres;
  yield* tryPostgres(() => migrate(postgres, { migrationsFolder: join(process.cwd(), "drizzle") }));

  // Set the bot's initial presence when Discord is ready:
  yield* trigger.discordEvent({
    eventName: "clientReady",
    handler: (readyClient) => Effect.gen(function* () {
      readyClient.user.setPresence({
        activities: [{ name: "Custom Status", type: ActivityType.Custom, state: "📜 Je respecte le règlement." }],
      });
      yield* Effect.logInfo(`Discord bot successfully started!! Logged in as ${readyClient.user.tag}`);
    }),
  });

  // Register Discord events before connecting:
  yield* channelMetadataSaverTrigger;
  yield* guildInventorySyncTrigger;
  yield* guildMemberSaverTrigger;
  yield* guildUpdateTrigger;
  yield* interactionCreateTrigger;
  yield* messageCreateTrigger;
  yield* messageUpdateTrigger;
  yield* newMessageSaverTrigger;
  yield* userUpdateTrigger;
  yield* voiceStateUpdateTrigger;
  const client = yield* DiscordClient;
  yield* tryDiscord(() => client.login(Redacted.value(DISCORD_BOT_TOKEN)));

  // Start scheduled jobs:
  yield* discordVoiceMinuteCron;
  yield* openRouterQuotaCron;

  // Run until SIGTERM or SIGINT, then stop listening before the layers drain and close:
  return yield* Effect.never;
});

// Build the clients first so they are released last, after the running tasks finish:
const clientsLayer = Layer.mergeAll(
  DiscordClient.layer,
  Postgres.layer,
  OpenRouterSdk.layer,
  OpenRouterQuota.layer,
  Github.layer,
  ExaClient.layer,
  Railway.layer,
);
const servicesLayer = Layer.mergeAll(DiscordTyping.layer, DiscordVoiceSessions.layer, OpenRouterPricing.layer, AiModel.layer).pipe(Layer.provideMerge(clientsLayer));
const appLayer = Triggers.layer.pipe(Layer.provideMerge(servicesLayer));

// Validate the whole configuration before building the services, and log fatal failures with the application logger:
Config.all(env).pipe(
  Effect.andThen(main.pipe(Effect.scoped, Effect.provide(appLayer))),
  Effect.tapCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError("Application stopped after a failure:", cause)),
  Effect.provide(loggerLayer),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
