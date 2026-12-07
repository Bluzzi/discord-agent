ALTER TABLE "discord_voice_minute" ADD COLUMN "muted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "discord_voice_minute" ADD COLUMN "deafened" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "discord_voice_minute" ALTER COLUMN "muted" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "discord_voice_minute" ALTER COLUMN "deafened" DROP DEFAULT;
