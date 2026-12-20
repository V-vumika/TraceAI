CREATE TABLE "publish_gates" (
	"workflow_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"dataset_id" uuid NOT NULL,
	"scorers" jsonb NOT NULL,
	"rule" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	CONSTRAINT "publish_gates_scorers_check" CHECK (CASE WHEN jsonb_typeof("publish_gates"."scorers") = 'array'
      THEN jsonb_array_length("publish_gates"."scorers") BETWEEN 1 AND 20 ELSE false END),
	CONSTRAINT "publish_gates_rule_check" CHECK (CASE
      WHEN "publish_gates"."rule"->>'type' = 'absolute' AND jsonb_typeof("publish_gates"."rule"->'min_pass_rate') = 'number'
        THEN ("publish_gates"."rule"->>'min_pass_rate')::numeric BETWEEN 0 AND 1 AND NOT ("publish_gates"."rule" ? 'max_drop')
      WHEN "publish_gates"."rule"->>'type' = 'relative' AND jsonb_typeof("publish_gates"."rule"->'max_drop') = 'number'
        THEN ("publish_gates"."rule"->>'max_drop')::numeric BETWEEN 0 AND 1 AND NOT ("publish_gates"."rule" ? 'min_pass_rate')
      ELSE false END)
);
--> statement-breakpoint
ALTER TABLE "publish_gates" ADD CONSTRAINT "publish_gates_workspace_workflow_fk" FOREIGN KEY ("workspace_id","workflow_id") REFERENCES "public"."workflows"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publish_gates" ADD CONSTRAINT "publish_gates_workspace_dataset_fk" FOREIGN KEY ("workspace_id","dataset_id") REFERENCES "public"."datasets"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "publish_gates_workspace_dataset_idx" ON "publish_gates" USING btree ("workspace_id","dataset_id");