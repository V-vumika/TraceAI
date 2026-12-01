ALTER TABLE "step_runs" ADD COLUMN "attempt" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "retry_at" timestamp with time zone;