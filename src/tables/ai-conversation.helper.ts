import type { aiCauseEnum } from "#/tables/ai-conversation.table";
import type { ModelMessage, StepResult, ToolSet } from "ai";
import { AiModel } from "#/integrations/ai-sdk.client";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { tableAiConversationMessage } from "#/tables/ai-conversation-message.table";
import { tableAiConversation } from "#/tables/ai-conversation.table";
import { asSchema } from "ai";
import { eq } from "drizzle-orm";
import { Cause, DateTime, Effect, Exit, Schema } from "effect";

export class AiConversationError extends Schema.TaggedError<AiConversationError>()("AiConversationError", { message: Schema.String }) {}

// Store binary data as base64, which the AI SDK accepts back as file data, and keep every other value as is:
const toStoredJson = (value: unknown): unknown => {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (Array.isArray(value)) return value.map(toStoredJson);
  if (value === null || typeof value !== "object" || "toJSON" in value) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, toStoredJson(entry)]));
};

/** Save a new AI conversation with its initial messages, and return the functions that save its steps and its outcome */
export const startAiConversation = Effect.fn("startAiConversation")(function* (conversation: {
  cause: typeof aiCauseEnum.enumValues[number];
  instructions: string;
  tools: ToolSet;
  messages: ModelMessage[];
  guildId: string;
  channelId: string;
  discordMessageId?: string;
  scheduledTaskId?: string;
  requesterId: string;
}) {
  const postgres = yield* Postgres;
  const model = yield* AiModel;

  // Describe the tools as the model receives them:
  const tools = yield* Effect.forEach(Object.entries(conversation.tools), ([name, tool]) => Effect.promise(async () => ({
    name,
    description: tool.description ?? null,
    inputSchema: await asSchema(tool.inputSchema).jsonSchema,
  })));

  const [saved] = yield* tryPostgres(() => postgres.insert(tableAiConversation).values({
    cause: conversation.cause,
    model: model.modelId,
    instructions: conversation.instructions,
    tools,
    guildId: conversation.guildId,
    channelId: conversation.channelId,
    discordMessageId: conversation.discordMessageId,
    scheduledTaskId: conversation.scheduledTaskId,
    requesterId: conversation.requesterId,
  }).returning({ id: tableAiConversation.id }));
  if (saved === undefined) return yield* new AiConversationError({ message: "AI conversation not created" });
  const conversationId = saved.id;

  // Save messages in order, with the step metadata on the first message of each step:
  let nextPosition = 0;
  const saveMessages = Effect.fn("saveAiConversationMessages")(function* (messages: readonly ModelMessage[], step?: StepResult<ToolSet>) {
    if (messages.length === 0) return;
    const firstPosition = nextPosition;
    nextPosition += messages.length;

    yield* tryPostgres(() => postgres.insert(tableAiConversationMessage).values(messages.map((message, index) => ({
      conversationId,
      position: firstPosition + index,
      stepNumber: step?.stepNumber,
      role: message.role,
      message: toStoredJson(message),
      ...(step !== undefined && index === 0 ? {
        modelUsed: step.model.modelId,
        finishReason: step.finishReason,
        inputTokenCount: step.usage.inputTokens,
        outputTokenCount: step.usage.outputTokens,
      } : {}),
    }))));
  });
  yield* saveMessages(conversation.messages);

  return {
    id: conversationId,
    saveStep: (step: StepResult<ToolSet>) => saveMessages(step.response.messages, step),
    finish: Effect.fn("finishAiConversation")(function* (exit: Exit.Exit<unknown, unknown>) {
      // Record how the conversation ended:
      const finishedAt = DateTime.toDateUtc(yield* DateTime.now);
      const outcome = Exit.isSuccess(exit) ? { status: "completed" as const, error: null } : (
        Cause.hasInterruptsOnly(exit.cause) ? { status: "interrupted" as const, error: null } : { status: "failed" as const, error: Cause.pretty(exit.cause) }
      );
      yield* tryPostgres(() => postgres.update(tableAiConversation).set({ ...outcome, finishedAt }).where(eq(tableAiConversation.id, conversationId)));
    }),
  };
});
