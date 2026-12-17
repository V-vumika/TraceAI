CREATE TABLE IF NOT EXISTS traceai.step_metrics_1m
(
    workspace_id UUID,
    workflow_id Nullable(UUID),
    minute DateTime('UTC'),
    mode LowCardinality(String),
    span_kind LowCardinality(String),
    node_id LowCardinality(String),
    gen_ai_system LowCardinality(String),
    gen_ai_model LowCardinality(String),
    calls SimpleAggregateFunction(sum, UInt64),
    errors SimpleAggregateFunction(sum, UInt64),
    duration_quantiles AggregateFunction(quantilesTDigest(0.5, 0.95, 0.99), Float64),
    input_tokens SimpleAggregateFunction(sum, UInt64),
    output_tokens SimpleAggregateFunction(sum, UInt64),
    cost_usd SimpleAggregateFunction(sum, Float64),
    priced_calls SimpleAggregateFunction(sum, UInt64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(minute)
ORDER BY (workspace_id, minute, workflow_id, mode, span_kind, node_id, gen_ai_system, gen_ai_model)
TTL minute + INTERVAL 30 DAY
SETTINGS allow_nullable_key = 1, index_granularity = 1024;

CREATE TABLE IF NOT EXISTS traceai.run_metrics_1m
(
    workspace_id UUID,
    workflow_id Nullable(UUID),
    minute DateTime('UTC'),
    mode LowCardinality(String),
    runs SimpleAggregateFunction(sum, UInt64),
    successes SimpleAggregateFunction(sum, UInt64),
    errors SimpleAggregateFunction(sum, UInt64),
    duration_quantiles AggregateFunction(quantilesTDigest(0.5, 0.95, 0.99), Float64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(minute)
ORDER BY (workspace_id, minute, workflow_id, mode)
TTL minute + INTERVAL 30 DAY
SETTINGS allow_nullable_key = 1, index_granularity = 1024;

CREATE MATERIALIZED VIEW IF NOT EXISTS traceai.step_metrics_1m_mv TO traceai.step_metrics_1m AS
SELECT
    workspace_id,
    workflow_id,
    toDateTime(toStartOfMinute(start_time), 'UTC') AS minute,
    mode,
    span_kind,
    node_id,
    gen_ai_system,
    gen_ai_model,
    count() AS calls,
    countIf(status = 'error') AS errors,
    quantilesTDigestState(0.5, 0.95, 0.99)(duration_ms) AS duration_quantiles,
    sum(ifNull(span.input_tokens, 0)) AS input_tokens,
    sum(ifNull(span.output_tokens, 0)) AS output_tokens,
    sum(ifNull(span.cost_usd, 0.0)) AS cost_usd,
    countIf(isNotNull(span.cost_usd)) AS priced_calls
FROM traceai.spans AS span
WHERE span_kind IN ('step', 'llm')
GROUP BY workspace_id, workflow_id, minute, mode, span_kind, node_id, gen_ai_system, gen_ai_model;

CREATE MATERIALIZED VIEW IF NOT EXISTS traceai.run_metrics_1m_mv TO traceai.run_metrics_1m AS
WITH if(
    isNotNull(run_id) AND attributes['status'] IN ('succeeded', 'failed', 'timed_out', 'cancelled'),
    attributes['status'],
    status
) AS outcome
SELECT
    workspace_id,
    workflow_id,
    toDateTime(toStartOfMinute(start_time), 'UTC') AS minute,
    mode,
    count() AS runs,
    countIf(outcome IN ('succeeded', 'ok')) AS successes,
    countIf(outcome IN ('failed', 'timed_out', 'error')) AS errors,
    quantilesTDigestState(0.5, 0.95, 0.99)(duration_ms) AS duration_quantiles
FROM traceai.spans
WHERE span_kind = 'run'
GROUP BY workspace_id, workflow_id, minute, mode;
