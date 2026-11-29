import { Config, Option, Schema } from "effect";
import "dotenv/config";

const optional = <A>(config: Config.Config<A>) => config.pipe(Config.option, Config.map(Option.getOrUndefined));

/** Environment variables, read where they are used and validated together at startup */
export const env = {
  // PostgreSQL connection URL:
  POSTGRESQL_URL: Config.Redacted("POSTGRESQL_URL"),

  // Discord user ID of the bot:
  DISCORD_BOT_ID: Config.String("DISCORD_BOT_ID"),
  // Token used to authenticate the bot with Discord:
  DISCORD_BOT_TOKEN: Config.Redacted("DISCORD_BOT_TOKEN"),
  // Bot name used in the model instructions:
  DISCORD_BOT_NAME: Config.String("DISCORD_BOT_NAME"),

  // OpenRouter API key used for model requests and quota checks:
  OPENROUTER_API_KEY: Config.Redacted("OPENROUTER_API_KEY"),
  // OpenRouter model ID used for replies:
  OPENROUTER_MODEL: Config.String("OPENROUTER_MODEL").pipe(Config.withDefault("deepseek/deepseek-v4.1-flash-1017")),

  // Greatly increases the GitHub API rate limit. A token with public-only access is recommended:
  GITHUB_TOKEN: optional(Config.Redacted("GITHUB_TOKEN")),
  // Railway project token for the sandbox environment:
  RAILWAY_TOKEN: optional(Config.schema(Schema.Redacted(Schema.Trim.check(Schema.isNonEmpty())), "RAILWAY_TOKEN")),
  // Exa API key used for web search:
  EXA_API_KEY: Config.Redacted("EXA_API_KEY"),

  // Set by Railway: delay between SIGTERM and SIGKILL, used to finish in-flight work before a deployment stops:
  RAILWAY_DEPLOYMENT_DRAINING_SECONDS: Config.Int("RAILWAY_DEPLOYMENT_DRAINING_SECONDS").pipe(Config.withDefault(0)),
};
