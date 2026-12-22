import { effectTool } from "#/utils/ai-tool";
import { Effect, Schema } from "effect";

export const toolGroup = Schema.Literals(["discord", "github", "metric"]);

export const makeToolLoaderTools = () => ({
  tools_load: effectTool({
    description: "Load a tool group before using it. discord: server management, moderation, members, roles, channels, threads, messages, rich messages, reactions, polls, events, invites, webhooks, emojis. github: public repositories and repositories where the GitHub App is installed. metric: guild message and voice statistics, your AI conversations and model usage.",
    inputSchema: Schema.Struct({ group: toolGroup }),
    execute: ({ group }) => Effect.succeed({ loadedGroup: group }),
  }),
});
