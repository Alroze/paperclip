ALTER TABLE "plugin_jobs" ADD COLUMN IF NOT EXISTS "schedule_override" text;--> statement-breakpoint
ALTER TABLE "plugin_jobs" ADD COLUMN IF NOT EXISTS "paused_by_operator" boolean DEFAULT false NOT NULL;
