CREATE TABLE "eval_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"eval_run_id" uuid NOT NULL,
	"dataset_id" uuid NOT NULL,
	"dataset_item_id" uuid NOT NULL,
	"run_id" uuid,
	"output" jsonb,
	"scores" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"passed" boolean,
	"cost_usd" numeric(12, 6),
	"latency_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eval_results_scores_check" CHECK (jsonb_typeof("eval_results"."scores") = 'array'),
	CONSTRAINT "eval_results_cost_check" CHECK ("eval_results"."cost_usd" >= 0 AND "eval_results"."cost_usd" < 'Infinity'::numeric),
	CONSTRAINT "eval_results_latency_check" CHECK ("eval_results"."latency_ms" >= 0)
);
--> statement-breakpoint
CREATE TABLE "eval_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"dataset_id" uuid NOT NULL,
	"workflow_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"target_type" text NOT NULL,
	"node_id" text,
	"scorers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"concurrency" integer DEFAULT 1 NOT NULL,
	"aggregate" jsonb,
	"triggered_by" text DEFAULT 'manual' NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eval_runs_target_check" CHECK (
      ("eval_runs"."target_type" = 'workflow_version' AND "eval_runs"."node_id" IS NULL)
      OR ("eval_runs"."target_type" = 'node' AND "eval_runs"."node_id" IS NOT NULL AND btrim("eval_runs"."node_id") <> '')
    ),
	CONSTRAINT "eval_runs_status_check" CHECK ("eval_runs"."status" IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
	CONSTRAINT "eval_runs_trigger_check" CHECK ("eval_runs"."triggered_by" IN ('manual', 'publish_gate')),
	CONSTRAINT "eval_runs_concurrency_check" CHECK ("eval_runs"."concurrency" > 0),
	CONSTRAINT "eval_runs_scorers_check" CHECK (jsonb_typeof("eval_runs"."scorers") = 'array'),
	CONSTRAINT "eval_runs_aggregate_check" CHECK (jsonb_typeof("eval_runs"."aggregate") = 'object')
);
--> statement-breakpoint
-- Create the referenced composite keys before adding foreign keys.
CREATE UNIQUE INDEX "eval_runs_id_dataset_id_uidx" ON "eval_runs" USING btree ("id","dataset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dataset_items_dataset_id_id_uidx" ON "dataset_items" USING btree ("dataset_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "datasets_workspace_id_id_uidx" ON "datasets" USING btree ("workspace_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_versions_workflow_id_id_uidx" ON "workflow_versions" USING btree ("workflow_id","id");--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_eval_run_dataset_fk" FOREIGN KEY ("eval_run_id","dataset_id") REFERENCES "public"."eval_runs"("id","dataset_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_dataset_item_fk" FOREIGN KEY ("dataset_id","dataset_item_id") REFERENCES "public"."dataset_items"("dataset_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_workspace_dataset_fk" FOREIGN KEY ("workspace_id","dataset_id") REFERENCES "public"."datasets"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_workspace_workflow_fk" FOREIGN KEY ("workspace_id","workflow_id") REFERENCES "public"."workflows"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_workflow_version_fk" FOREIGN KEY ("workflow_id","version_id") REFERENCES "public"."workflow_versions"("workflow_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "eval_results_eval_run_item_uidx" ON "eval_results" USING btree ("eval_run_id","dataset_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "eval_results_run_id_uidx" ON "eval_results" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "eval_results_dataset_item_idx" ON "eval_results" USING btree ("dataset_id","dataset_item_id");--> statement-breakpoint
CREATE INDEX "eval_runs_dataset_created_idx" ON "eval_runs" USING btree ("dataset_id","created_at","id");
