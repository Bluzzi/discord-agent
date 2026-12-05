CREATE TYPE "public"."ai_conversation_status" AS ENUM('running', 'completed', 'failed', 'interrupted');--> statement-breakpoint
CREATE TABLE "ai_conversation_message" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"step_number" integer,
	"role" text NOT NULL,
	"message" jsonb NOT NULL,
	"model_used" text,
	"finish_reason" text,
	"input_token_count" integer,
	"output_token_count" integer,
	"created_at" timestamp DEFAULT (now() at time zone 'UTC') NOT NULL,
	CONSTRAINT "ai_conversation_message_position" UNIQUE("conversation_id","position")
);
--> statement-breakpoint
CREATE TABLE "ai_conversation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cause" "ai_cause" NOT NULL,
	"status" "ai_conversation_status" DEFAULT 'running' NOT NULL,
	"model" text NOT NULL,
	"instructions" text NOT NULL,
	"tools" jsonb NOT NULL,
	"guild_id" text,
	"channel_id" text,
	"discord_message_id" text,
	"scheduled_task_id" uuid,
	"requester_id" text,
	"error" text,
	"created_at" timestamp DEFAULT (now() at time zone 'UTC') NOT NULL,
	"finished_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "ai_conversation_message" ADD CONSTRAINT "ai_conversation_message_conversation_id_ai_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."ai_conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_usage" ADD CONSTRAINT "model_usage_conversation_id_ai_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."ai_conversation"("id") ON DELETE set null ON UPDATE no action;