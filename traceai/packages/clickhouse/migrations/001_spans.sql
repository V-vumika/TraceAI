CREATE DATABASE IF NOT EXISTS traceai;

CREATE TABLE IF NOT EXISTS traceai.spans
(
    workspace_id UUID,
    trace_id FixedString(32),
    span_id FixedString(16),
    parent_span_id Nullable(FixedString(16)),
    run_id Nullable(UUID),
    step_run_id Nullable(UUID),
    workflow_id Nullable(UUID),
    version_id Nullable(UUID),
    node_id LowCardinality(String),
    node_type LowCardinality(String),
    span_kind LowCardinality(String),
    name String,
    status LowCardinality(String),
    start_time DateTime64(6, 'UTC'),
    end_time DateTime64(6, 'UTC'),
    duration_ms Float64,
    attempt UInt16,

    gen_ai_system LowCardinality(String),
    gen_ai_model LowCardinality(String),
    input_tokens Nullable(UInt64),
    output_tokens Nullable(UInt64),
    cost_usd Nullable(Float64),

    input String CODEC(ZSTD(3)),
    output String CODEC(ZSTD(3)),
    payload_bucket String,
    payload_ref String,
    error_type LowCardinality(String),
    error_message String,
    attributes Map(String, String),
    mode LowCardinality(String),

    INDEX idx_trace trace_id TYPE bloom_filter GRANULARITY 4,
    INDEX idx_error error_message TYPE tokenbf_v1(8192, 3, 0) GRANULARITY 4
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(start_time)
ORDER BY (workspace_id, toStartOfHour(start_time), workflow_id, trace_id, span_id)
TTL toDateTime(start_time) + INTERVAL 30 DAY
SETTINGS allow_nullable_key = 1;
