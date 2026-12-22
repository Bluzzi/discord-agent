import { NodeRuntime } from "@effect/platform-node";
import { AiModel } from "#/integrations/ai-sdk.client";
import { DiscordClient, tryDiscord } from "#/integrations/discord.client";
import { DiscordTyping } from "#/integrations/discord.helper-typing";
import { DiscordVoiceSessions } from "#/integrations/discord.helper-voice";
import { ExaClient } from "#/integrations/exa.client";
import { Github, GithubApp } from "#/integrations/github.client";
import { OpenRouterSdk } from "#/integrations/openrouter.client";
import { OpenRouterModelInfo } from "#/integrations/openrouter.helper-model-info";
import { OpenRouterQuota } from "#/integrations/openrouter.helper-quota";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { Railway } from "#/integrations/railway.client";
import { aiReplyTrigger } from "#/triggers/ai-reply";
import { discordAvatarTrigger } from "#/triggers/discord-avatar";
import { discordChannelSyncTrigger } from "#/triggers/discord-channel-sync";
import { discordGuildSyncTrigger } from "#/triggers/discord-guild-sync";
import { discordMemberSyncTrigger } from "#/triggers/discord-member-sync";
import { discordMessageSyncTrigger } from "#/triggers/discord-message-sync";
import { discordPresenceTrigger } from "#/triggers/discord-presence";
import { discordVoiceMinuteTrigger } from "#/triggers/discord-voice-minute";
import { openRouterQuotaTrigger } from "#/triggers/openrouter-quota";
import { scheduledTaskTrigger } from "#/triggers/scheduled-task";
import { env } from "#/utils/env";
import { loggerLayer } from "#/utils/logger";
import { Triggers } from "#/utils/trigger";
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
  const postgres = yield* Postgres;
  yield* tryPostgres(() => migrate(postgres, { migrationsFolder: join(process.cwd(), "drizzle") }));

  // Register every trigger before connecting, so no startup event is missed:
  yield* discordPresenceTrigger;
  yield* discordAvatarTrigger;
  yield* aiReplyTrigger;
  yield* discordGuildSyncTrigger;
  yield* discordChannelSyncTrigger;
  yield* discordMemberSyncTrigger;
  yield* discordMessageSyncTrigger;
  yield* discordVoiceMinuteTrigger;
  yield* openRouterQuotaTrigger;
  yield* scheduledTaskTrigger;

  // Connect to Discord:
  const DISCORD_BOT_TOKEN = yield* env.DISCORD_BOT_TOKEN;
  const client = yield* DiscordClient;
  yield* tryDiscord(() => client.login(Redacted.value(DISCORD_BOT_TOKEN)));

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
  GithubApp.layer,
  ExaClient.layer,
  Railway.layer,
);
const servicesLayer = Layer.mergeAll(DiscordTyping.layer, DiscordVoiceSessions.layer, OpenRouterModelInfo.layer, AiModel.layer).pipe(Layer.provideMerge(clientsLayer));
const appLayer = Triggers.layer.pipe(Layer.provideMerge(servicesLayer));

// Validate the whole configuration before building the services, and log fatal failures with the application logger:
Config.all(env).pipe(
  Effect.andThen(main.pipe(Effect.scoped, Effect.provide(appLayer))),
  Effect.tapCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError("Application stopped after a failure:", cause)),
  Effect.provide(loggerLayer),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
