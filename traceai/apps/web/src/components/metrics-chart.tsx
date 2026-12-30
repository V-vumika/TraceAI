'use client';

import Link from 'next/link';
import { useId, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bar, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { fetchMetricPoints, type DashboardMetric, type MetricsMode } from '@/lib/metrics-api';
import { formatMetricValue, groupedCostRows, timeSeriesRows, type MetricRow, type metricWindow } from '@/lib/metric-series';
import { cn } from '@/lib/utils';

const seriesStyle = {
  runs: { label: 'Runs', color: 'var(--chart-1)', line: false },
  success_rate: { label: 'Success rate', color: 'var(--chart-2)', line: true },
  p50: { label: 'p50', color: '#0891b2', line: true },
  p95: { label: 'p95', color: '#2563eb', line: true },
  p99: { label: 'p99', color: '#7c3aed', line: true },
  cost_usd: { label: 'Estimated cost', color: '#7c3aed', line: false },
  input_tokens: { label: 'Input', color: '#2563eb', line: false },
  output_tokens: { label: 'Output', color: '#0891b2', line: false },
} as const satisfies Record<DashboardMetric, { label: string; color: string; line: boolean }>;

function MetricPlot({ rows, metrics, title, vertical }: {
  rows: MetricRow[];
  metrics: readonly [DashboardMetric, ...DashboardMetric[]];
  title: string;
  vertical: boolean;
}) {
  const primary = metrics[0];
  const rowByKey = new Map(rows.map((row) => [row.key, row]));
  const labelFor = (key: string) => rowByKey.get(key)?.label ?? key;
  const tickLabel = (key: string) => {
    const label = labelFor(key);
    return label.length > 19 ? label.slice(0, 17) + '…' : label;
  };
  const axisFormat = (value: number) => formatMetricValue(primary, value, true);
  const categoryAxis = { dataKey: 'key', tickFormatter: tickLabel, tickLine: false, axisLine: false, fontSize: 11, stroke: 'var(--muted-foreground)' };
  const valueAxis = { tickFormatter: axisFormat, tickLine: false, axisLine: false, fontSize: 11, stroke: 'var(--muted-foreground)', fontFamily: 'var(--font-jetbrains-mono)' };
  return (
    <div className={cn('min-w-0', vertical && 'max-h-64 overflow-y-auto')}>
      <ResponsiveContainer width="100%" height={vertical ? Math.max(208, 35 * rows.length + 32) : 208} minWidth={0}>
        <ComposedChart accessibilityLayer title={title} data={rows} layout={vertical ? 'vertical' : 'horizontal'}
          margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={vertical} horizontal={!vertical} stroke="var(--border)" strokeDasharray="3 4" />
          {vertical ? (
            <>
              <XAxis type="number" {...valueAxis} />
              <YAxis type="category" width={112} interval={0} {...categoryAxis} />
            </>
          ) : (
            <>
              <XAxis minTickGap={22} {...categoryAxis} />
              <YAxis width={66} {...valueAxis} domain={primary === 'success_rate' ? [0, 1] : [0, 'auto']}
                allowDecimals={primary !== 'runs' && primary !== 'input_tokens'} />
            </>
          )}
          <Tooltip cursor={{ stroke: 'var(--ring)', fill: 'var(--muted)', opacity: 0.5 }}
            content={({ active, label }) => {
              const row = rowByKey.get(String(label));
              if (!active || !row) return null;
              return (
                <div className="max-w-64 space-y-1 rounded-lg border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
                  <p className="font-semibold break-words">{row.label}</p>
                  {metrics.map((metric) => (
                    <div key={metric} className="flex justify-between gap-4">
                      <span>{seriesStyle[metric].label}</span>
                      <span className="font-mono font-medium tabular-nums">{formatMetricValue(metric, row.values[metric])}</span>
                    </div>
                  ))}
                </div>
              );
            }} />
          {metrics.map((metric) => {
            const { label, color, line } = seriesStyle[metric];
            const dataKey = (row: MetricRow) => row.values[metric] == null ? null : Number(row.values[metric]);
            return line
              ? <Line key={metric} name={label} dataKey={dataKey} stroke={color} strokeWidth={2.5}
                  dot={{ r: 2.5, fill: color, strokeWidth: 0 }} activeDot={{ r: 4 }} isAnimationActive={false} />
              : <Bar key={metric} name={label} dataKey={dataKey} fill={color} maxBarSize={26}
                  stackId={metrics.length > 1 ? 'tokens' : undefined}
                  radius={vertical ? [0, 4, 4, 0] : [4, 4, 0, 0]} isAnimationActive={false} />;
          })}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

type MetricsChartProps = {
  workspaceId: string;
  workflowId: string;
  mode: MetricsMode;
  window: ReturnType<typeof metricWindow>;
  title: string;
  metrics: readonly [DashboardMetric, ...DashboardMetric[]];
  costGroup?: 'time' | 'workflow' | 'model';
  workflowNames?: ReadonlyMap<string, string>;
  controls?: ReactNode;
  className?: string;
};

function MetricData({ rows, metrics, costGroup, title }: {
  rows: MetricRow[];
  metrics: MetricsChartProps['metrics'];
  costGroup: NonNullable<MetricsChartProps['costGroup']>;
  title: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className="border-t pt-2 text-xs" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="w-fit cursor-pointer text-muted-foreground">
        View data<span className="sr-only"> for {title}</span>
      </summary>
      {open && (
        <div className="mt-2 max-h-56 overflow-auto">
          <table className="w-full text-left font-mono tabular-nums">
            <thead>
              <tr className="border-b">
                <th scope="col" className="py-2">{costGroup === 'time' ? 'Time (UTC)' : costGroup === 'workflow' ? 'Workflow' : 'Model'}</th>
                {metrics.map((metric) => <th key={metric} scope="col" className="py-2 pl-2 text-right">{seriesStyle[metric].label}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} className="border-b last:border-0">
                  <th scope="row" className="py-2 font-normal [overflow-wrap:anywhere]">{row.label}</th>
                  {metrics.map((metric) => <td key={metric} className="py-2 pl-2 text-right">{formatMetricValue(metric, row.values[metric])}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}

export function MetricsChart({
  workspaceId, workflowId, mode, window, title, metrics, costGroup = 'time', workflowNames, controls, className,
}: MetricsChartProps) {
  const heading = useId();
  const groupBy = costGroup === 'time' ? window.groupBy : costGroup;
  const filters = { from: window.from, to: window.to, mode, ...(workflowId && { workflowId }) };
  const query = useQuery({
    queryKey: ['dashboard-metric', workspaceId, filters, metrics, groupBy],
    queryFn: ({ signal }) => Promise.all(metrics.map(async (metric) => ({
      metric,
      points: (await fetchMetricPoints(workspaceId, filters, metric, groupBy, signal)).points,
    }))),
    retry: false,
  });
  const rows = costGroup === 'time'
    ? timeSeriesRows(window, query.data ?? [])
    : groupedCostRows(query.data?.[0]?.points ?? [], costGroup, workflowNames ?? new Map());
  const hasData = rows.some(({ values }) => metrics.some((metric) => values[metric] != null));

  return (
    <section aria-labelledby={heading} aria-busy={query.isFetching}
      className={cn('min-w-0 rounded-2xl border bg-card px-4 pb-3 pt-4 sm:px-5', className)}>
      <div className="mb-3 flex min-h-9 flex-wrap items-center justify-between gap-2">
        <h2 id={heading} className="font-semibold tracking-tight">{title}</h2>
        {controls ?? (metrics.length > 1 && (
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {metrics.map((metric) => (
              <li key={metric} className="flex items-center gap-1.5">
                <span aria-hidden="true" className="size-2 rounded-full" style={{ background: seriesStyle[metric].color }} />
                {seriesStyle[metric].label}
              </li>
            ))}
          </ul>
        ))}
      </div>
      {query.isPending ? (
        <p role="status" className="grid min-h-52 place-items-center text-sm text-muted-foreground">Loading metrics…</p>
      ) : query.isError ? (
        <div role="alert" className="grid min-h-52 content-center justify-items-center gap-2 text-sm">
          {query.error instanceof ApiError && query.error.status === 401
            ? <Link href="/login" className="underline underline-offset-4">Sign in to view metrics</Link>
            : <>
                <p>Could not load this chart.</p>
                <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>Try again</Button>
              </>}
        </div>
      ) : !hasData ? (
        <p role="status" className="grid min-h-52 place-items-center text-center text-sm text-muted-foreground">
          {metrics[0] === 'cost_usd' ? 'No cost estimates in this period.' : 'No data in this period.'}
        </p>
      ) : (
        <>
          <MetricPlot rows={rows} metrics={metrics} title={title} vertical={costGroup !== 'time'} />
          <MetricData rows={rows} metrics={metrics} costGroup={costGroup} title={title} />
        </>
      )}
    </section>
  );
}
