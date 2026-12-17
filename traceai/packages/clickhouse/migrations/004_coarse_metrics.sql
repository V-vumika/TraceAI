-- Keep projections in sync when AggregatingMergeTree combines minute rows.
ALTER TABLE traceai.run_metrics_1m MODIFY SETTING deduplicate_merge_projection_mode = 'rebuild';
ALTER TABLE traceai.step_metrics_1m MODIFY SETTING deduplicate_merge_projection_mode = 'rebuild';

ALTER TABLE traceai.run_metrics_1m ADD PROJECTION IF NOT EXISTS hourly_metrics
(
    SELECT workspace_id, mode, toStartOfHour(minute) AS hour, workflow_id,
        sum(runs), sum(successes), sum(errors),
        quantilesTDigestMergeState(0.5, 0.95, 0.99)(duration_quantiles)
    GROUP BY workspace_id, mode, hour, workflow_id
);

ALTER TABLE traceai.step_metrics_1m ADD PROJECTION IF NOT EXISTS hourly_metrics
(
    SELECT workspace_id, mode, span_kind, toStartOfHour(minute) AS hour, workflow_id,
        node_id, gen_ai_system, gen_ai_model, sum(calls), sum(errors),
        sum(input_tokens), sum(output_tokens), sum(cost_usd), sum(priced_calls),
        quantilesTDigestMergeState(0.5, 0.95, 0.99)(duration_quantiles)
    GROUP BY workspace_id, mode, span_kind, hour, workflow_id, node_id, gen_ai_system, gen_ai_model
);

ALTER TABLE traceai.run_metrics_1m ADD PROJECTION IF NOT EXISTS daily_metrics
(
    SELECT workspace_id, mode, toStartOfDay(minute) AS day, workflow_id,
        sum(runs), sum(successes), sum(errors),
        quantilesTDigestMergeState(0.5, 0.95, 0.99)(duration_quantiles)
    GROUP BY workspace_id, mode, day, workflow_id
);

ALTER TABLE traceai.step_metrics_1m ADD PROJECTION IF NOT EXISTS daily_metrics
(
    SELECT workspace_id, mode, span_kind, toStartOfDay(minute) AS day, workflow_id,
        node_id, gen_ai_system, gen_ai_model, sum(calls), sum(errors),
        sum(input_tokens), sum(output_tokens), sum(cost_usd), sum(priced_calls),
        quantilesTDigestMergeState(0.5, 0.95, 0.99)(duration_quantiles)
    GROUP BY workspace_id, mode, span_kind, day, workflow_id, node_id, gen_ai_system, gen_ai_model
);

-- Build projections for the minute rows already present on existing volumes.
ALTER TABLE traceai.run_metrics_1m MATERIALIZE PROJECTION hourly_metrics SETTINGS mutations_sync = 1;
ALTER TABLE traceai.step_metrics_1m MATERIALIZE PROJECTION hourly_metrics SETTINGS mutations_sync = 1;
ALTER TABLE traceai.run_metrics_1m MATERIALIZE PROJECTION daily_metrics SETTINGS mutations_sync = 1;
ALTER TABLE traceai.step_metrics_1m MATERIALIZE PROJECTION daily_metrics SETTINGS mutations_sync = 1;
