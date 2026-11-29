import { Client, GatewayIntentBits, Partials } from "discord.js";
import { Context, Effect, Layer, Schema } from "effect";

export class DiscordError extends Schema.TaggedError<DiscordError>()("DiscordError", { cause: Schema.Defect() }) {
  public override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** Run a Discord.js call and keep its rejection as a typed failure */
export const tryDiscord = <Call extends () => PromiseLike<unknown>>(call: Call): Effect.Effect<Awaited<ReturnType<Call>>, DiscordError> => Effect.tryPromise({
  try: async (): Promise<Awaited<ReturnType<Call>>> => await call() as Awaited<ReturnType<Call>>,
  catch: (cause) => new DiscordError({ cause }),
});

export class DiscordClient extends Context.Service<DiscordClient, Client>()("discord-agent/integrations/DiscordClient") {
  // Create the client and close the gateway connection when the application stops:
  public static readonly layer = Layer.effect(DiscordClient, Effect.acquireRelease(
    Effect.sync(() => new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildScheduledEvents,
      ],
      partials: [
        Partials.Channel,
        Partials.Message,
        Partials.Reaction,
      ],
    })),
    (client) => Effect.promise(() => client.destroy()),
  ));
}
