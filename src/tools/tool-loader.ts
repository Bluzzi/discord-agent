import { effectTool } from "#/utils/ai-tool";
import { Effect, Schema } from "effect";

export const toolGroup = Schema.Literals(["discord", "github"]);

export const makeToolLoaderTools = () => ({
  tools_load: effectTool({
    description: "Load a tool group before using it. discord: server management, moderation, members, roles, channels, threads, messages, rich messages, reactions, polls, events, invites, webhooks, emojis and statistics. github: public repositories and repositories where the GitHub App is installed.",
    inputSchema: Schema.Struct({ group: toolGroup }),
    execute: ({ group }) => Effect.succeed({ loadedGroup: group }),
  }),
});
