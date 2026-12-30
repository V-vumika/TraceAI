'use client';

import Link from 'next/link';
import { useCallback, useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { formatMetricValue } from '@/lib/metric-series';
import { fetchMetricPoints, type MetricsMode, type NodeRankingMetric } from '@/lib/metrics-api';

const rankings = [
  { metric: 'step_errors', title: 'Top failing nodes', valueLabel: 'Failed steps', empty: 'No failed nodes in this period.' },
  { metric: 'step_p95', title: 'Slowest nodes', valueLabel: 'p95 latency', empty: 'No step durations in this period.' },
  { metric: 'cost_usd', title: 'Most expensive nodes', valueLabel: 'Estimated cost', empty: 'No priced node calls in this period.' },
] as const;

type RankingProps = {
  workspaceId: string;
  workflowId: string;
  mode: MetricsMode;
  window: { from: string; to: string };
  workflowNames: ReadonlyMap<string, string>;
};

function NodeRanking({ workspaceId, workflowId, mode, window, workflowNames, metric, title, valueLabel, empty }: RankingProps & {
  metric: NodeRankingMetric;
  title: string;
  valueLabel: string;
  empty: string;
}) {
  const heading = useId();
  const filters = { from: window.from, to: window.to, mode, ...(workflowId && { workflowId }) };
  const query = useQuery({
    queryKey: ['dashboard-metric', workspaceId, filters, metric, 'workflow_node'],
    queryFn: ({ signal }) => fetchMetricPoints(workspaceId, filters, metric, 'workflow_node', signal),
    retry: false,
  });
  const points = query.data?.points ?? [];

  return (
    <section aria-labelledby={heading} aria-busy={query.isFetching}
      className="min-w-0 rounded-2xl border bg-muted p-4 sm:p-5">
      <h3 id={heading} className="font-semibold tracking-tight">{title}</h3>
      {query.isPending ? (
        <p role="status" className="mt-4 text-sm text-muted-foreground">Loading ranking…</p>
      ) : query.isError ? (
        <div role="alert" className="mt-4 space-y-2 text-sm">
          {query.error instanceof ApiError && query.error.status === 401
            ? <Link href="/login" className="underline underline-offset-4">Sign in to view metrics</Link>
            : <>
                <p>Could not load this ranking.</p>
                <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>Try again</Button>
              </>}
        </div>
      ) : points.length === 0 ? (
        <p role="status" className="mt-4 text-sm text-muted-foreground">{empty}</p>
      ) : (
        <table className="mt-3 w-full table-fixed text-left text-sm">
          <thead className="border-b text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="w-6 py-2 font-medium"><span className="sr-only">Rank</span>#</th>
              <th scope="col" className="py-2 font-medium">Node</th>
              <th scope="col" className="w-28 py-2 text-right font-medium">{valueLabel}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {points.map(({ key, workflowId, value }, index) => (
              <tr key={JSON.stringify([workflowId, key])}>
                <td className="py-2.5 align-top tabular-nums text-muted-foreground">{index + 1}</td>
                <th scope="row" className="py-2.5 pr-2 font-medium break-words">
                  {key}
                  <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                    {workflowId ? workflowNames.get(workflowId) ?? workflowId : 'No workflow'}
                  </span>
                </th>
                <td className="py-2.5 text-right align-top font-mono tabular-nums break-words">{formatMetricValue(metric, value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function NodeRankings(props: RankingProps) {
  const heading = useId();
  const [nearViewport, setNearViewport] = useState(false);
  const observe = useCallback((section: HTMLElement | null) => {
    if (!section) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        observer.disconnect();
        setNearViewport(true);
      }
    }, { rootMargin: '160px 0px' });
    observer.observe(section);
    return () => observer.disconnect();
  }, []);

  return (
    <section ref={observe} aria-labelledby={heading} className="min-h-36 space-y-3 pt-2">
      <h2 id={heading} className="text-xl font-semibold tracking-tight">Node rankings</h2>
      {nearViewport && (
        <div className="grid items-start gap-4 lg:grid-cols-3">
          {rankings.map((ranking) => <NodeRanking key={ranking.metric} {...props} {...ranking} />)}
        </div>
      )}
    </section>
  );
}
