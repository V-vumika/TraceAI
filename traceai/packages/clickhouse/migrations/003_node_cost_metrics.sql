CREATE TABLE IF NOT EXISTS traceai.node_cost_metrics
(
    workspace_id UUID,
    workflow_id Nullable(UUID),
    mode LowCardinality(String),
    node_id LowCardinality(String),
    bucket_minutes UInt8,
    bucket DateTime('UTC'),
    cost_usd Float64
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(bucket)
ORDER BY (workspace_id, mode, bucket_minutes, bucket, workflow_id, node_id)
TTL bucket + INTERVAL 30 DAY + INTERVAL 1 HOUR
SETTINGS allow_nullable_key = 1, index_granularity = 1024;

-- Writer retries preserve the call's timestamp and land in the same window.
CREATE VIEW IF NOT EXISTS traceai.node_cost_batch AS
WITH toStartOfMinute(now('UTC') - INTERVAL 30 DAY) AS oldest_minute,
selected_calls AS (
    SELECT workspace_id, workflow_id, mode, trace_id, span_id, parent_span_id, node_id, start_time, cost_usd
    FROM traceai.spans
    WHERE span_kind = 'llm' AND isNotNull(cost_usd)
        AND start_time >= oldest_minute + toIntervalDay({day_offset:UInt8})
        AND ({day_offset:UInt8} = 25 OR start_time < oldest_minute + toIntervalDay({day_offset:UInt8} + 5))
), priced_calls AS (
    SELECT workspace_id, workflow_id, mode, trace_id, span_id, parent_span_id, node_id,
        toStartOfMinute(min(start_time)) AS minute, max(assumeNotNull(cost_usd)) AS cost
    FROM selected_calls
    GROUP BY workspace_id, workflow_id, mode, trace_id, span_id, parent_span_id, node_id
), parent_steps AS (
    SELECT workspace_id, workflow_id, mode, trace_id, span_id, node_id
    FROM traceai.spans
    WHERE span_kind = 'step' AND node_id != ''
        AND (workspace_id, trace_id) IN (
            SELECT workspace_id, trace_id
            FROM selected_calls
            WHERE node_id = '' AND isNotNull(parent_span_id)
        )
), attributed_calls AS (
    SELECT call.workspace_id AS workspace_id, call.workflow_id AS workflow_id,
        call.mode AS mode, call.minute AS minute, call.cost AS cost,
        coalesce(nullIf(call.node_id, ''), nullIf(parent.node_id, '')) AS attributed_node
    FROM priced_calls AS call
    LEFT ANY JOIN parent_steps AS parent
        ON call.workspace_id = parent.workspace_id AND call.mode = parent.mode
        AND isNotDistinctFrom(call.workflow_id, parent.workflow_id)
        AND call.trace_id = parent.trace_id AND call.parent_span_id = parent.span_id
        AND call.node_id = ''
)
SELECT workspace_id, workflow_id, mode, assumeNotNull(attributed_node) AS node_id,
    bucket_minutes,
    if(bucket_minutes = 60, toStartOfHour(minute), minute) AS bucket,
    sum(cost) AS cost_usd
FROM attributed_calls
ARRAY JOIN [toUInt8(1), toUInt8(60)] AS bucket_minutes
WHERE isNotNull(attributed_node)
GROUP BY workspace_id, workflow_id, mode, attributed_node, bucket_minutes, bucket;

-- Publish all windows together. The join can still find parents from earlier windows.
CREATE VIEW IF NOT EXISTS traceai.node_cost_batches AS
SELECT * FROM traceai.node_cost_batch(day_offset = 0)
UNION ALL SELECT * FROM traceai.node_cost_batch(day_offset = 5)
UNION ALL SELECT * FROM traceai.node_cost_batch(day_offset = 10)
UNION ALL SELECT * FROM traceai.node_cost_batch(day_offset = 15)
UNION ALL SELECT * FROM traceai.node_cost_batch(day_offset = 20)
UNION ALL SELECT * FROM traceai.node_cost_batch(day_offset = 25);

CREATE MATERIALIZED VIEW IF NOT EXISTS traceai.node_cost_metrics_mv
REFRESH AFTER 5 MINUTE TO traceai.node_cost_metrics AS
SELECT * FROM traceai.node_cost_batches
SETTINGS max_threads = 1, max_insert_threads = 1,
    max_bytes_before_external_group_by = 256000000, max_bytes_before_external_sort = 256000000,
    min_insert_block_size_rows = 65536, min_insert_block_size_bytes = 8388608;

-- Also update volumes that already have the earlier unbatched refresh.
ALTER TABLE traceai.node_cost_metrics_mv MODIFY QUERY
SELECT * FROM traceai.node_cost_batches
SETTINGS max_threads = 1, max_insert_threads = 1,
    max_bytes_before_external_group_by = 256000000, max_bytes_before_external_sort = 256000000,
    min_insert_block_size_rows = 65536, min_insert_block_size_bytes = 8388608;
