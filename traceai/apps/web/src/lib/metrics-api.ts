import { apiFetch } from './api';

export type DashboardMetric =
  | 'runs' | 'success_rate' | 'p50' | 'p95' | 'p99'
  | 'cost_usd' | 'input_tokens' | 'output_tokens';
export type NodeRankingMetric = 'step_errors' | 'step_p95' | 'cost_usd';
export type MetricsMode = 'production' | 'test' | 'external';
export type MetricsGroup = 'hour' | 'day' | 'workflow' | 'model' | 'workflow_node';
export type MetricValue = number | string | null;
export type MetricPoint = { key: string | null; workflowId?: string | null; provider?: string | null; value: MetricValue };

export function fetchMetricPoints(
  workspaceId: string,
  filters: { from: string; to: string; mode: MetricsMode; workflowId?: string },
  metric: DashboardMetric | NodeRankingMetric,
  groupBy: MetricsGroup,
  signal: AbortSignal,
) {
  const query = new URLSearchParams({ ...filters, metric, groupBy });
  return apiFetch<{ points: MetricPoint[] }>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/metrics?${query}`,
    { signal, cache: 'no-store' },
  );
}
