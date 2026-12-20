ALTER TABLE "eval_results" ADD COLUMN "input" jsonb DEFAULT 'null'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_results" ADD COLUMN "expected_output" jsonb;--> statement-breakpoint
ALTER TABLE "eval_results" ADD COLUMN "status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
UPDATE "eval_results" AS result
SET "input" = item."input", "expected_output" = item."expected_output"
FROM "dataset_items" AS item
WHERE result."dataset_item_id" = item."id";--> statement-breakpoint
UPDATE "eval_results" AS result
SET "status" = CASE WHEN run."status" IN ('succeeded', 'failed', 'cancelled', 'timed_out')
  THEN run."status" ELSE 'running' END
FROM "workflow_runs" AS run
WHERE result."run_id" = run."id";--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "eval_run_id" uuid;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "eval_node_id" text;--> statement-breakpoint
CREATE INDEX "workflow_runs_eval_status_idx" ON "workflow_runs" USING btree ("eval_run_id","status") WHERE "workflow_runs"."eval_run_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_status_check" CHECK ("eval_results"."status" IN ('pending', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out'));--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_eval_node_check" CHECK ("workflow_runs"."eval_node_id" IS NULL OR "workflow_runs"."eval_run_id" IS NOT NULL);
