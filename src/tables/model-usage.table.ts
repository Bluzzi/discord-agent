import { columns } from "#/integrations/postgres.helper-timestamps";
import { aiCauseEnum, tableAiConversation } from "#/tables/ai-conversation.table";
import { integer, numeric, pgTable, text, uuid } from "drizzle-orm/pg-core";

export const tableModelUsage = pgTable("model_usage", {
  id: uuid("id").primaryKey().defaultRandom(),
  cause: aiCauseEnum("cause").notNull(),
  conversationId: uuid("conversation_id").references(() => tableAiConversation.id, { onDelete: "set null" }),
  stepCount: integer("step_count"),
  inputTokenCount: integer("input_token_count").notNull(),
  inputCacheReadTokenCount: integer("input_cache_read_token_count"),
  outputTokenCount: integer("output_token_count").notNull(),
  inputPrice: numeric("input_price", { precision: 12, scale: 10, mode: "number" }),
  outputPrice: numeric("output_price", { precision: 12, scale: 10, mode: "number" }),
  modelUsed: text("model_used").notNull(),

  createdAt: columns.createdAt,
});
