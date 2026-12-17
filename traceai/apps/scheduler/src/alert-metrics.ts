import { createClickHouseReader, type ClickHouseConnection } from '@traceai/clickhouse';
import type { alertRules } from '@traceai/db';

type MetricRule = Pick<typeof alertRules.$inferSelect, 'workspaceId' | 'workflowId' | 'metric' | 'windowMinutes'>;
export type ReadAlertMetric = (rule: MetricRule, windowEnd: Date, signal: AbortSignal) => Promise<number | null>;

export const minuteMs = 60_000;

const metrics = {
  error_rate: {
    table: 'run_metrics_1m',
    value: 'sum(errors) / nullIf(sum(runs), 0)',
  },
  p95_latency_ms: {
    table: 'run_metrics_1m',
    value: 'if(sum(runs) > 0, quantilesTDigestMerge(0.5, 0.95, 0.99)(duration_quantiles)[2], NULL)',
  },
  failed_runs: {
    table: 'run_metrics_1m',
    value: 'sum(errors)',
  },
  cost_usd: {
    table: 'step_metrics_1m',
    value: 'multiIf(sum(calls) = 0, 0, sum(priced_calls) = 0, NULL, sum(cost_usd))',
  },
} as const;

export function createAlertMetricReader(connection: ClickHouseConnection): ReadAlertMetric {
  return async (rule, windowEnd, signal) => {
    const read = createClickHouseReader(connection);
    const { value, table } = metrics[rule.metric];
    const end = windowEnd.getTime();
    const [row] = await read(`
      SELECT ${value} AS value
      FROM ${table}
      WHERE workspace_id = {workspace:UUID} AND mode = 'production'
        AND minute >= fromUnixTimestamp64Milli({from:Int64}, 'UTC')
        AND minute < fromUnixTimestamp64Milli({to:Int64}, 'UTC')
        ${rule.workflowId ? 'AND workflow_id = {workflow:UUID}' : ''}
        ${rule.metric === 'cost_usd' ? "AND span_kind = 'llm'" : ''}
      SETTINGS max_threads = 1 FORMAT JSONEachRow
    `, {
      workspace: rule.workspaceId,
      from: String(end - rule.windowMinutes * minuteMs),
      to: String(end),
      ...(rule.workflowId && { workflow: rule.workflowId }),
    }, signal);
    if (row && typeof row === 'object' && 'value' in row) {
      if (row.value === null) return null;
      const amount = typeof row.value === 'string' && /^\d+$/.test(row.value)
        ? Number(row.value) : row.value;
      if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) return amount;
    }
    throw new Error('ClickHouse returned an invalid alert metric.');
  };
}
