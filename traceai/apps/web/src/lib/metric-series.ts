import type { DashboardMetric, MetricPoint, MetricValue, NodeRankingMetric } from './metrics-api';

const count = new Intl.NumberFormat();
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const percentage = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const currency = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const duration = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

export function formatMetricValue(metric: DashboardMetric | NodeRankingMetric, value: MetricValue | undefined, axis = false) {
  if (value == null) return '—';
  const numeric = Number(value);
  if (metric === 'success_rate') return percentage.format(numeric);
  if (metric === 'cost_usd') return numeric > 0 && numeric < 0.000001 ? '<$0.000001' : currency.format(numeric);
  if (metric === 'p50' || metric === 'p95' || metric === 'p99' || metric === 'step_p95') {
    return numeric >= 1_000 ? `${duration.format(numeric / 1_000)} s` : `${duration.format(numeric)} ms`;
  }
  return axis ? compact.format(numeric) : count.format(typeof value === 'string' ? BigInt(value) : value);
}

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export type DashboardPeriod = '24h' | '7d' | '30d';
export type MetricSeries = { metric: DashboardMetric; points: MetricPoint[] };
export type MetricRow = {
  key: string;
  label: string;
  values: Partial<Record<DashboardMetric, MetricValue>>;
};

export function metricWindow(period: DashboardPeriod, now: number) {
  const end = Math.floor(now / minute) * minute + minute;
  const duration = { '24h': day, '7d': 7 * day, '30d': 30 * day }[period];
  const groupBy = period === '24h' ? 'hour' : 'day';
  return { from: new Date(end - duration).toISOString(), to: new Date(end).toISOString(), groupBy } as const;
}

const dayLabel = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' });
const hourLabel = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const totals = new Set<DashboardMetric>(['runs', 'input_tokens', 'output_tokens']);

export function timeSeriesRows(window: ReturnType<typeof metricWindow>, series: MetricSeries[]): MetricRow[] {
  const bucket = window.groupBy === 'hour' ? hour : day;
  const end = Date.parse(window.to);
  const indexes = series.map(({ metric, points }) => ({
    metric,
    byTime: new Map(points.flatMap(({ key, value }) => key === null ? [] : [[Date.parse(key), value]])),
  }));
  const rows: MetricRow[] = [];
  for (let time = Math.floor(Date.parse(window.from) / bucket) * bucket; time < end; time += bucket) {
    const values: MetricRow['values'] = {};
    for (const { metric, byTime } of indexes) {
      const value = byTime.get(time);
      values[metric] = value === undefined ? (byTime.size && totals.has(metric) ? 0 : null) : value;
    }
    const date = dayLabel.format(time);
    rows.push({
      key: String(time),
      label: window.groupBy === 'hour' ? `${date}, ${hourLabel.format(time)}` : date,
      values,
    });
  }
  return rows;
}

export function groupedCostRows(
  points: MetricPoint[],
  groupBy: 'workflow' | 'model',
  workflowNames: ReadonlyMap<string, string>,
): MetricRow[] {
  return points.map(({ key, provider, value }) => ({
    key: JSON.stringify([key, provider]),
    label: groupBy === 'workflow'
      ? key === null ? 'No workflow' : workflowNames.get(key) ?? key
      : [provider, key ?? 'Unknown model'].filter(Boolean).join(' / '),
    values: { cost_usd: value },
  })).sort((left, right) => {
    const a = left.values.cost_usd;
    const b = right.values.cost_usd;
    return Number(b ?? -1) - Number(a ?? -1) || left.label.localeCompare(right.label);
  });
}
