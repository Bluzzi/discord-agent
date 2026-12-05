import { columns } from "#/integrations/postgres.helper-timestamps";
import { tableAiConversation } from "#/tables/ai-conversation.table";
import { integer, jsonb, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";

export const tableAiConversationMessage = pgTable("ai_conversation_message", {
  id: uuid("id").primaryKey().defaultRandom(),
  conversationId: uuid("conversation_id").notNull().references(() => tableAiConversation.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  stepNumber: integer("step_number"),
  role: text("role").notNull(),
  message: jsonb("message").notNull(),

  // Step metadata, on the first message of each step:
  modelUsed: text("model_used"),
  finishReason: text("finish_reason"),
  inputTokenCount: integer("input_token_count"),
  outputTokenCount: integer("output_token_count"),

  createdAt: columns.createdAt,
}, (table) => [
  unique("ai_conversation_message_position").on(table.conversationId, table.position),
]);
