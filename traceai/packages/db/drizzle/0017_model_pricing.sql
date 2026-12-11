CREATE TABLE "model_pricing" (
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"input_per_1m" numeric(18, 8) NOT NULL,
	"output_per_1m" numeric(18, 8) NOT NULL,
	"effective_from" date NOT NULL,
	CONSTRAINT "model_pricing_provider_model_effective_from_pk" PRIMARY KEY("provider","model","effective_from"),
	CONSTRAINT "model_pricing_nonnegative_rates" CHECK (
      "model_pricing"."input_per_1m" >= 0 AND "model_pricing"."input_per_1m" < 'Infinity'::numeric AND
      "model_pricing"."output_per_1m" >= 0 AND "model_pricing"."output_per_1m" < 'Infinity'::numeric
    )
);
--> statement-breakpoint
-- Standard text-token rates from https://developers.openai.com/api/docs/models/gpt-4o-mini
INSERT INTO "model_pricing" ("provider", "model", "input_per_1m", "output_per_1m", "effective_from")
VALUES
    ('mock', 'mock-1', 0, 0, '1970-01-01'),
    ('openai', 'gpt-4o-mini', 0.15, 0.60, '2026-12-11'),
    ('openai', 'gpt-4o-mini-2024-07-18', 0.15, 0.60, '2026-12-11');
