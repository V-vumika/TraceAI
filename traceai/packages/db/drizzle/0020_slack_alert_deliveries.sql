CREATE TABLE "alert_slack_deliveries" (
	"event_id" uuid NOT NULL,
	"credential_id" uuid NOT NULL,
	"details" jsonb NOT NULL,
	"available_at" timestamp with time zone,
	"lease_id" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"firing_sent_at" timestamp with time zone,
	"resolved_sent_at" timestamp with time zone,
	CONSTRAINT "alert_slack_deliveries_event_id_credential_id_pk" PRIMARY KEY("event_id","credential_id")
);
--> statement-breakpoint
ALTER TABLE "alert_slack_deliveries" ADD CONSTRAINT "alert_slack_deliveries_event_id_alert_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."alert_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alert_slack_deliveries_due_idx" ON "alert_slack_deliveries" USING btree ("available_at","event_id","credential_id") WHERE "alert_slack_deliveries"."available_at" IS NOT NULL;