import { columns } from "#/integrations/postgres.helper-timestamps";
import { jsonb, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const aiCauseEnum = pgEnum("ai_cause", [
  "reply_to_message",
  "reply_decision",
  "discord_presence",
  "consolidate_user_memory",
  "clean_up_skills",
  "scheduled_task",
]);

export const aiConversationStatusEnum = pgEnum("ai_conversation_status", ["running", "completed", "failed", "interrupted"]);

export const tableAiConversation = pgTable("ai_conversation", {
  id: uuid("id").primaryKey().defaultRandom(),
  cause: aiCauseEnum("cause").notNull(),
  status: aiConversationStatusEnum("status").notNull().default("running"),

  // What the model received, besides the messages:
  model: text("model").notNull(),
  instructions: text("instructions").notNull(),
  tools: jsonb("tools").notNull(),

  // Where the conversation comes from:
  guildId: text("guild_id"),
  channelId: text("channel_id"),
  discordMessageId: text("discord_message_id"),
  scheduledTaskId: uuid("scheduled_task_id"),
  requesterId: text("requester_id"),

  error: text("error"),
  createdAt: columns.createdAt,
  finishedAt: timestamp("finished_at"),
});
