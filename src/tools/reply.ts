import { effectTool } from "#/utils/ai-tool";
import { Effect, Schema } from "effect";

export const makeReplyTools = () => ({
  reply_end: effectTool({
    description: "End your turn once all your messages are sent.",
    inputSchema: Schema.Struct({}),
    execute: () => Effect.succeed({ ended: true }),
  }),
});
