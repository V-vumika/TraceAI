'use client';

import Link from 'next/link';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import {
  activeEval, evalPollMs, evalReportPageSize, evalTargetLabel, fetchEvalItem, fetchEvalReport,
  type EvalResult, type EvalSummary,
} from '@/lib/evals-api';
import { formatMetricValue } from '@/lib/metric-series';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const scoreFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const scorerLabels: Readonly<Record<string, string>> = {
  exact: 'Exact match', contains: 'Contains', regex: 'Regex', json_schema: 'JSON Schema', numeric: 'Numeric', llm_judge: 'LLM judge',
};

function itemOutcome(item: EvalResult) {
  if (item.status !== 'succeeded') return item.status.replaceAll('_', ' ');
  return item.passed === null ? 'ungraded' : item.passed ? 'passed' : 'failed checks';
}

export function evalSummaryMetrics(summary: EvalSummary) {
  return [
    { label: 'Items finished', value: `${summary.finishedCount} / ${summary.itemCount}` },
    {
      label: 'Pass rate', value: formatMetricValue('success_rate', summary.passRate),
      detail: summary.gradedCount ? `${summary.passedCount} of ${summary.gradedCount} graded items passed` : 'No graded items',
    },
    { label: 'Mean score', value: summary.meanScore === null ? '—' : scoreFormat.format(summary.meanScore) },
    {
      label: 'Workflow cost', value: formatMetricValue('cost_usd', summary.costUsd),
      detail: summary.costCount < summary.itemCount ? `Recorded for ${summary.costCount} of ${summary.itemCount} items` : undefined,
    },
    { label: 'Median runtime', value: formatMetricValue('p50', summary.medianLatencyMs) },
  ];
}

function Summary({ summary }: { summary: EvalSummary }) {
  return (
    <dl aria-label="Evaluation summary" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {evalSummaryMetrics(summary).map(({ label, value, detail }) => (
        <div key={label} className="min-w-0 rounded-xl border bg-card p-4">
          <dt className="text-sm font-medium text-muted-foreground">{label}</dt>
          <dd className="mt-1.5 break-all text-xl font-semibold tabular-nums">{value}</dd>
          {detail && <dd className="mt-1 text-xs text-muted-foreground">{detail}</dd>}
        </div>
      ))}
    </dl>
  );
}

export function EvalSnapshots({ evalRunId, item, stacked = false }: { evalRunId: string; item: EvalResult; stacked?: boolean }) {
  const data = useQuery({
    queryKey: ['eval-item', evalRunId, item.datasetItemId, item.status],
    queryFn: ({ signal }) => fetchEvalItem(evalRunId, item.datasetItemId, signal),
    retry: false,
  });
  if (data.isPending) return <p role="status" className="mt-3 text-sm text-muted-foreground">Loading item data…</p>;
  if (data.isError) return (
    <div role="alert" className="mt-3 flex flex-wrap items-center gap-2 text-sm">
      {data.error.message}<Button type="button" variant="outline" size="sm" onClick={() => void data.refetch()}>Try again</Button>
    </div>
  );
  const snapshots = [
    { label: 'Input', value: JSON.stringify(data.data.input, null, 2) },
    { label: 'Expected output', value: data.data.hasExpectedOutput ? JSON.stringify(data.data.expectedOutput, null, 2) : undefined },
    { label: 'Recorded output', value: data.data.hasOutput ? JSON.stringify(data.data.output, null, 2) : undefined },
  ];
  return (
    <dl className={`mt-3 grid gap-3 ${stacked ? '' : 'md:grid-cols-3'}`}>
      {snapshots.map(({ label, value }) => (
        <div key={label} className="min-w-0 space-y-1.5">
          <dt className="text-sm font-medium">{label}</dt>
          <dd>{value === undefined ? <p className="text-sm text-muted-foreground">Unset</p> : (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-muted p-2.5 font-mono text-xs">{value}</pre>
          )}</dd>
        </div>
      ))}
    </dl>
  );
}

export function EvalItemOutcome({ item }: { item: EvalResult }) {
  const failed = item.passed === false || item.status === 'failed' || item.status === 'timed_out';
  const tone = failed ? 'bg-destructive/10 text-destructive' : item.passed
    ? 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-muted text-muted-foreground';
  return <span className={`rounded-full px-2.5 py-1 text-xs font-medium capitalize ${tone}`}>{itemOutcome(item)}</span>;
}

export function EvalItemMeasurements({ item }: { item: EvalResult }) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
        <dl className="flex flex-wrap gap-x-6 gap-y-2">
          <div className="flex items-baseline gap-2"><dt className="text-muted-foreground">Workflow cost</dt>
            <dd className="tabular-nums">{formatMetricValue('cost_usd', item.costUsd)}</dd></div>
          <div className="flex items-baseline gap-2"><dt className="text-muted-foreground">Runtime</dt>
            <dd className="tabular-nums">{formatMetricValue('p50', item.latencyMs)}</dd></div>
        </dl>
        {item.runId && <Link href={`/runs/${item.runId}`} className="underline underline-offset-4">View workflow run</Link>}
      </div>
      {item.scores.length > 0 && (
        <ul aria-label="Scorer results" className="divide-y rounded-md border bg-muted/30 px-3">
          {item.scores.map(({ scorer, score, passed, reasoning }, scoreIndex) => (
            <li key={`${scorer}-${scoreIndex}`} className="space-y-1 py-2.5 text-sm">
              <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
                <span className="break-all font-medium">{Object.hasOwn(scorerLabels, scorer) ? scorerLabels[scorer] : scorer}</span>
                <span className="tabular-nums text-muted-foreground">{scoreFormat.format(score)} / 1 · {passed ? 'Passed' : 'Failed'}</span>
              </div>
              {reasoning && <p className="[overflow-wrap:anywhere] text-muted-foreground">{reasoning}</p>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Item({ evalRunId, item, index }: { evalRunId: string; item: EvalResult; index: number }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <li className="space-y-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">Item {index}</h3>
          <p className="mt-1 truncate font-mono text-xs text-muted-foreground">{item.inputPreview}</p>
        </div>
        <EvalItemOutcome item={item} />
      </div>
      <EvalItemMeasurements item={item} />
      <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary className="cursor-pointer text-sm underline underline-offset-4">View input and output</summary>
        {expanded && <EvalSnapshots evalRunId={evalRunId} item={item} />}
      </details>
    </li>
  );
}

export function EvalReport({ evalRunId }: { evalRunId: string }) {
  const [offset, setOffset] = useState(0);
  const report = useQuery({
    queryKey: ['eval-report', evalRunId, offset],
    queryFn: ({ signal }) => fetchEvalReport(evalRunId, offset, signal),
    placeholderData: keepPreviousData,
    refetchInterval: (query) => activeEval(query.state.data?.evalRun.status) && !query.state.error ? evalPollMs : false,
    retry: false,
  });
  const status = report.error instanceof ApiError ? report.error.status : undefined;
  const data = status === 401 || status === 404 ? undefined : report.data;

  return (
    <main className="mx-auto w-full max-w-5xl space-y-5 px-4 py-7 sm:px-6">
      <Link className="break-words text-sm underline underline-offset-4" href={data ? `/datasets/${data.evalRun.datasetId}` : '/datasets'}>
        {data ? `Back to ${data.datasetName}` : 'Back to datasets'}
      </Link>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 break-words">
          <h1 className="text-2xl font-semibold tracking-tight">Evaluation report</h1>
          {data && <p className="mt-1 text-sm text-muted-foreground">
            {evalTargetLabel(data)}{data.evalRun.nodeId ? ` · Node ${data.evalRun.nodeId}` : ''} ·{' '}
            <time dateTime={data.evalRun.createdAt}>{dateFormat.format(new Date(data.evalRun.createdAt))}</time>
          </p>}
        </div>
        {data && <p role="status" className="rounded-full border bg-muted/50 px-3 py-1 text-sm capitalize">{data.evalRun.status}</p>}
      </header>
      {report.isPending && <p role="status" className="text-sm text-muted-foreground">Loading evaluation report…</p>}
      {report.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {status === 401 ? <Link className="underline" href="/login">Sign in to view this evaluation</Link>
            : <>{report.error.message} {status !== 404 && (
              <Button type="button" variant="outline" size="sm" onClick={() => void report.refetch()}>Try again</Button>
            )}</>}
        </div>
      )}
      {data && (
        <>
          <Summary summary={data.summary} />
          <section aria-labelledby="eval-items" className="space-y-3">
            <h2 id="eval-items" className="text-lg font-semibold">Item results</h2>
            {report.isPlaceholderData ? <p role="status" className="text-sm text-muted-foreground">Loading items…</p>
              : data.results.length === 0 ? <p className="text-sm text-muted-foreground">No items on this page.</p> : (
                <ul className="space-y-3">
                  {data.results.map((item, index) => (
                    <Item key={item.datasetItemId} item={item} evalRunId={evalRunId} index={offset + index + 1} />
                  ))}
                </ul>
              )}
            {(offset > 0 || data.nextOffset !== null) && (
              <nav aria-label="Evaluation item pages" className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-muted-foreground">Page {Math.floor(offset / evalReportPageSize) + 1}</p>
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={offset === 0 || report.isPlaceholderData}
                    onClick={() => setOffset(Math.max(0, offset - evalReportPageSize))}>Previous</Button>
                  <Button type="button" size="sm" variant="outline" disabled={data.nextOffset === null || report.isPlaceholderData}
                    onClick={() => { if (data.nextOffset !== null) setOffset(data.nextOffset); }}>Next</Button>
                </div>
              </nav>
            )}
          </section>
        </>
      )}
    </main>
  );
}
