'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { activeEval, evalPollMs, evalTargetLabel, fetchDatasetEvals } from '@/lib/evals-api';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function DatasetEvaluations({ datasetId }: { datasetId: string }) {
  const [baseline, setBaseline] = useState('');
  const [candidate, setCandidate] = useState('');
  const evaluations = useInfiniteQuery({
    queryKey: ['dataset-evals', datasetId],
    queryFn: ({ pageParam, signal }) => fetchDatasetEvals(datasetId, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: (page) => page.nextOffset ?? undefined,
    refetchInterval: (query) => query.state.data?.pages.some((page) => page.evalRuns.some(({ status }) => activeEval(status)))
      ? evalPollMs : false,
    retry: false,
  });
  const rows = evaluations.data?.pages.flatMap((page) => page.evalRuns) ?? [];
  const canCompare = baseline !== candidate && rows.some(({ id }) => id === baseline) && rows.some(({ id }) => id === candidate);

  return (
    <section aria-labelledby="dataset-evaluations" className="space-y-3">
      <h2 id="dataset-evaluations" className="text-lg font-semibold">Evaluations</h2>
      {evaluations.isPending && <p role="status" className="text-sm text-muted-foreground">Loading evaluations…</p>}
      {evaluations.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {evaluations.error.message}
          <Button type="button" variant="outline" size="sm" onClick={() => void evaluations.refetch()}>Try again</Button>
        </div>
      )}
      {evaluations.isSuccess && !rows.length && <p className="text-sm text-muted-foreground">No evaluations yet.</p>}
      {rows.length > 1 && (
        <div className="flex flex-wrap items-end gap-3 rounded-xl border bg-card p-4">
          {[
            { label: 'Baseline', value: baseline, other: candidate, onChange: setBaseline },
            { label: 'Candidate', value: candidate, other: baseline, onChange: setCandidate },
          ].map(({ label, value, other, onChange }) => (
            <label key={label} className="flex min-w-0 flex-1 basis-48 flex-col gap-1.5 text-sm font-medium">
              {label}
              <select className="h-9 w-full min-w-0 truncate rounded-md border bg-background px-2 text-sm font-normal"
                value={value} onChange={(event) => onChange(event.target.value)}>
                <option value="">Select an evaluation</option>
                {rows.map((row) => (
                  <option key={row.id} value={row.id} disabled={row.id === other}>
                    {evalTargetLabel(row)}{row.nodeId ? ` · Node ${row.nodeId}` : ''} · {dateFormat.format(new Date(row.createdAt))}
                  </option>
                ))}
              </select>
            </label>
          ))}
          {canCompare ? (
            <Button asChild size="sm"><Link href={`/evals/compare?${new URLSearchParams({ a: baseline, b: candidate })}`}>
              Compare evaluations
            </Link></Button>
          ) : <Button type="button" size="sm" disabled>Compare evaluations</Button>}
        </div>
      )}
      {rows.length > 0 && (
        <ul className="divide-y rounded-xl border bg-card">
          {rows.map((row) => (
            <li key={row.id}>
              <Link href={`/evals/${row.id}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 hover:bg-muted/50">
                <span className="min-w-0 break-words text-sm font-medium">
                  {evalTargetLabel(row)}{row.nodeId ? ` · Node ${row.nodeId}` : ''}
                </span>
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
                  <span className="capitalize">{row.status}</span>
                  <time dateTime={row.createdAt}>{dateFormat.format(new Date(row.createdAt))}</time>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {evaluations.hasNextPage && (
        <Button type="button" variant="outline" size="sm" disabled={evaluations.isFetching}
          onClick={() => void evaluations.fetchNextPage()}>
          {evaluations.isFetchingNextPage ? 'Loading…' : 'Load more evaluations'}
        </Button>
      )}
    </section>
  );
}
