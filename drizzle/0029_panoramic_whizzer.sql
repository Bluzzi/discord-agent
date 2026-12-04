ALTER TYPE "public"."ai_cause" ADD VALUE 'scheduled_task';--> statement-breakpoint
CREATE TABLE "scheduled_task" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"cron" text,
	"run_at" timestamp,
	"prompt" text NOT NULL,
	"note" text,
	"last_run_at" timestamp,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"deleted_by" text,
	"deleted_at" timestamp,
	"created_at" timestamp DEFAULT (now() at time zone 'UTC') NOT NULL,
	"updated_at" timestamp DEFAULT (now() at time zone 'UTC') NOT NULL,
	CONSTRAINT "scheduled_task_cron_or_run_at" CHECK (("scheduled_task"."cron" is null) <> ("scheduled_task"."run_at" is null))
);
