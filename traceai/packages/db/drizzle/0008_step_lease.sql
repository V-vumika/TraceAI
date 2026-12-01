ALTER TABLE "step_runs" ADD COLUMN "lease_id" uuid;--> statement-breakpoint
ALTER TABLE "step_runs" ADD COLUMN "lease_expires_at" timestamp with time zone;