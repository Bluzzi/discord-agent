ALTER TABLE "discord_voice_minute" ADD COLUMN "muted" boolean;--> statement-breakpoint
ALTER TABLE "discord_voice_minute" ADD COLUMN "deafened" boolean;--> statement-breakpoint
ALTER TABLE "discord_voice_minute" ADD COLUMN "speaking" boolean;