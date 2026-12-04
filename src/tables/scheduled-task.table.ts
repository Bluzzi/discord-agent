import { columns, utcNow } from "#/integrations/postgres.helper-timestamps";
import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const tableScheduledTask = pgTable("scheduled_task", {
  id: uuid("id").primaryKey().defaultRandom(),
  guildId: text("guild_id").notNull(),
  channelId: text("channel_id").notNull(),
  cron: text("cron"),
  runAt: timestamp("run_at"),
  prompt: text("prompt").notNull(),
  note: text("note"),
  lastRunAt: timestamp("last_run_at"),
  createdBy: text("created_by").notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedByAt: timestamp("updated_by_at").notNull().default(utcNow),
  deletedBy: text("deleted_by"),
  deletedAt: timestamp("deleted_at"),

  createdAt: columns.createdAt,
  updatedAt: columns.updatedAt,
}, (table) => [
  // Every task runs either on a cron expression or once at a date:
  check("scheduled_task_cron_or_run_at", sql`(${table.cron} is null) <> (${table.runAt} is null)`),
]);
