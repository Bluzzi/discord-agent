import { Config, Option, Schema } from "effect";
import "dotenv/config";

const optional = <A>(config: Config.Config<A>) => config.pipe(Config.option, Config.map(Option.getOrUndefined));

/** Environment variables, read where they are used and validated together at startup */
export const env = {
  // PostgreSQL connection URL:
  POSTGRESQL_URL: Config.Redacted("POSTGRESQL_URL"),

  // Token used to authenticate the bot with Discord:
  DISCORD_BOT_TOKEN: Config.Redacted("DISCORD_BOT_TOKEN"),
  // Bot name used in the model instructions:
  DISCORD_BOT_NAME: Config.String("DISCORD_BOT_NAME"),

  // OpenRouter API key used for model requests and quota checks:
  OPENROUTER_API_KEY: Config.Redacted("OPENROUTER_API_KEY"),
  // OpenRouter model ID used for replies:
  OPENROUTER_MODEL: Config.String("OPENROUTER_MODEL").pipe(Config.withDefault("deepseek/deepseek-v4.1-flash-1017")),

  // Vercel AI Gateway API key (Token Pass). When set, replies use Vercel AI Gateway instead of OpenRouter:
  AI_GATEWAY_API_KEY: optional(Config.schema(Schema.Redacted(Schema.Trim.check(Schema.isNonEmpty())), "AI_GATEWAY_API_KEY")),
  // Vercel AI Gateway model ID used for replies when AI_GATEWAY_API_KEY is set:
  AI_GATEWAY_MODEL: Config.String("AI_GATEWAY_MODEL").pipe(Config.withDefault("deepseek/deepseek-v4.1-flash-1214")),

  // Greatly increases the GitHub API rate limit. A token with public-only access is recommended:
  GITHUB_TOKEN: optional(Config.Redacted("GITHUB_TOKEN")),
  // GitHub App ID, used with its private key to work on the repositories where the app is installed:
  GITHUB_APP_ID: optional(Config.String("GITHUB_APP_ID")),
  // GitHub App private key (PEM):
  GITHUB_APP_PRIVATE_KEY: optional(Config.Redacted("GITHUB_APP_PRIVATE_KEY")),
  // Railway project token for the sandbox environment:
  RAILWAY_TOKEN: optional(Config.schema(Schema.Redacted(Schema.Trim.check(Schema.isNonEmpty())), "RAILWAY_TOKEN")),
  // Exa API key used for web search:
  EXA_API_KEY: Config.Redacted("EXA_API_KEY"),

  // Set by Railway: delay between SIGTERM and SIGKILL, used to finish in-flight work before a deployment stops:
  RAILWAY_DEPLOYMENT_DRAINING_SECONDS: Config.Int("RAILWAY_DEPLOYMENT_DRAINING_SECONDS").pipe(Config.withDefault(0)),
};
