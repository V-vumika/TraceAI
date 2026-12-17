CREATE TABLE "alert_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule_id" uuid NOT NULL,
	"status" text NOT NULL,
	"value" numeric NOT NULL,
	"fired_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"notified" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "alert_events_status_check" CHECK (
      ("alert_events"."status" = 'firing' AND "alert_events"."resolved_at" IS NULL)
      OR ("alert_events"."status" = 'resolved' AND "alert_events"."resolved_at" IS NOT NULL AND "alert_events"."resolved_at" >= "alert_events"."fired_at")
    ),
	CONSTRAINT "alert_events_value_check" CHECK ("alert_events"."value" >= 0 AND "alert_events"."value" < 'Infinity'::numeric),
	CONSTRAINT "alert_events_notified_check" CHECK (jsonb_typeof("alert_events"."notified") = 'array')
);
--> statement-breakpoint
CREATE TABLE "alert_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"workflow_id" uuid,
	"metric" text NOT NULL,
	"operator" text NOT NULL,
	"threshold" numeric NOT NULL,
	"window_minutes" integer NOT NULL,
	"cooldown_minutes" integer DEFAULT 0 NOT NULL,
	"channels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text DEFAULT 'ok' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_rules_metric_check" CHECK ("alert_rules"."metric" IN ('error_rate', 'p95_latency_ms', 'cost_usd', 'failed_runs')),
	CONSTRAINT "alert_rules_operator_check" CHECK ("alert_rules"."operator" IN ('>', '>=', '<', '<=', '=')),
	CONSTRAINT "alert_rules_threshold_check" CHECK (
      "alert_rules"."threshold" >= 0 AND "alert_rules"."threshold" < 'Infinity'::numeric
      AND ("alert_rules"."metric" <> 'error_rate' OR "alert_rules"."threshold" <= 1)
    ),
	CONSTRAINT "alert_rules_window_check" CHECK ("alert_rules"."window_minutes" BETWEEN 1 AND 43200 AND "alert_rules"."cooldown_minutes" >= 0),
	CONSTRAINT "alert_rules_channels_check" CHECK (jsonb_typeof("alert_rules"."channels") = 'array'),
	CONSTRAINT "alert_rules_state_check" CHECK ("alert_rules"."state" IN ('ok', 'firing', 'resolved'))
);
--> statement-breakpoint
ALTER TABLE "alert_events" ADD CONSTRAINT "alert_events_rule_id_alert_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."alert_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_rules" ADD CONSTRAINT "alert_rules_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_workspace_id_id_uidx" ON "workflows" USING btree ("workspace_id","id");--> statement-breakpoint
ALTER TABLE "alert_rules" ADD CONSTRAINT "alert_rules_workspace_workflow_fk" FOREIGN KEY ("workspace_id","workflow_id") REFERENCES "public"."workflows"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alert_events_rule_fired_idx" ON "alert_events" USING btree ("rule_id","fired_at","id");--> statement-breakpoint
CREATE INDEX "alert_rules_workspace_created_idx" ON "alert_rules" USING btree ("workspace_id","created_at","id");
