'use client';

import Link from 'next/link';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import {
  activeEval, evalPollMs, evalReportPageSize, evalTargetLabel, fetchEvalComparison,
  type EvalComparisonData, type EvalComparisonItem, type EvalReportHeader,
} from '@/lib/evals-api';
import { EvalItemMeasurements, EvalItemOutcome, EvalSnapshots, evalSummaryMetrics } from './eval-report';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const changeLabels = {
  improved: { label: 'Improved', tone: 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200' },
  regressed: { label: 'Regressed', tone: 'bg-destructive/10 text-destructive' },
  unchanged: { label: 'Unchanged', tone: 'bg-muted text-muted-foreground' },
  not_comparable: { label: 'Not comparable', tone: 'bg-muted text-muted-foreground' },
};
const reasons = {
  missing_item: 'This item appears in only one evaluation.',
  changed_item: 'The saved input or expected output changed.',
  changed_scorers: 'The evaluations use different scorer settings.',
  unfinished: 'An item result is still pending or running.',
  ungraded: 'At least one result has no grade.',
};

function ReportLabel({ label, report }: { label: string; report: EvalReportHeader }) {
  const { id, status, nodeId, createdAt } = report.evalRun;
  return (
    <>
      <p className="font-medium">{label}</p>
      <Link className="mt-1 block break-words underline underline-offset-4" href={`/evals/${id}`}>
        {evalTargetLabel(report)}{nodeId ? ` · Node ${nodeId}` : ''}
      </Link>
      <p className="mt-1 text-xs font-normal text-muted-foreground">
        <time dateTime={createdAt}>{dateFormat.format(new Date(createdAt))}</time> · <span className="capitalize">{status}</span>
      </p>
    </>
  );
}

function ComparisonMetrics({ data }: { data: EvalComparisonData }) {
  const baseline = evalSummaryMetrics(data.baseline.summary);
  const candidate = evalSummaryMetrics(data.candidate.summary);
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <table aria-label="Evaluation metrics by run" className="w-full table-fixed text-left text-sm">
        <thead className="bg-muted/40">
          <tr className="align-top [&>th]:p-2 sm:[&>th]:p-4">
            <th scope="col" className="w-1/4 font-medium text-muted-foreground">Metric</th>
            <th scope="col" className="font-normal"><ReportLabel label="Baseline" report={data.baseline} /></th>
            <th scope="col" className="font-normal"><ReportLabel label="Candidate" report={data.candidate} /></th>
          </tr>
        </thead>
        <tbody>
          {baseline.map((metric, index) => (
            <tr key={metric.label} className="border-t align-top [&>*]:p-2 sm:[&>*]:p-4">
              <th scope="row" className="font-medium text-muted-foreground">{metric.label}</th>
              {[metric, candidate[index]!].map(({ value, detail }, side) => (
                <td key={side}>
                  <p className="break-words font-semibold tabular-nums">{value}</p>
                  {detail && <p className="mt-1 text-xs text-muted-foreground">{detail}</p>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ComparisonItem({ item, data, index }: { item: EvalComparisonItem; data: EvalComparisonData; index: number }) {
  const [expanded, setExpanded] = useState(false);
  const { label, tone } = changeLabels[item.change];
  const sides = [
    { label: 'Baseline', runId: data.baseline.evalRun.id, result: item.baseline },
    { label: 'Candidate', runId: data.candidate.evalRun.id, result: item.candidate },
  ];
  return (
    <li className="space-y-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Item {index}</h3>
        <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${tone}`}>{label}</span>
      </div>
      {item.change === 'not_comparable' && <p className="text-sm text-muted-foreground">{reasons[item.reason]}</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        {sides.map(({ label, result }) => (
          <section key={label} aria-label={label} className="min-w-0 space-y-3 rounded-md border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-medium">{label}</h4>
              {result && <EvalItemOutcome item={result} />}
            </div>
            {result ? (
              <>
                <p className="truncate font-mono text-xs text-muted-foreground">{result.inputPreview}</p>
                <EvalItemMeasurements item={result} />
              </>
            ) : <p className="text-sm text-muted-foreground">No saved result</p>}
          </section>
        ))}
      </div>
      <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary className="cursor-pointer text-sm underline underline-offset-4">View inputs and outputs</summary>
        {expanded && <div className="mt-3 grid gap-3 sm:grid-cols-2">
          {sides.map(({ label, runId, result }) => (
            <section key={label} aria-label={`${label} values`} className="min-w-0 rounded-md border p-3">
              <h4 className="text-sm font-medium">{label}</h4>
              {result ? <EvalSnapshots evalRunId={runId} item={result} stacked />
                : <p className="mt-3 text-sm text-muted-foreground">No saved values</p>}
            </section>
          ))}
        </div>}
      </details>
    </li>
  );
}

export function EvalComparison({ a, b }: { a: string; b: string }) {
  const [offset, setOffset] = useState(0);
  const comparison = useQuery({
    queryKey: ['eval-comparison', a, b, offset],
    queryFn: ({ signal }) => fetchEvalComparison(a, b, offset, signal),
    placeholderData: keepPreviousData,
    refetchInterval: ({ state }) => !state.error &&
      (activeEval(state.data?.baseline.evalRun.status) || activeEval(state.data?.candidate.evalRun.status)) ? evalPollMs : false,
    retry: false,
  });
  const status = comparison.error instanceof ApiError ? comparison.error.status : undefined;
  const data = status && status >= 400 && status < 500 ? undefined : comparison.data;
  const nextOffset = data?.nextOffset ?? null;

  return (
    <main className="mx-auto w-full max-w-5xl space-y-5 px-4 py-7 sm:px-6">
      <Link className="break-words text-sm underline underline-offset-4"
        href={data ? `/datasets/${data.baseline.evalRun.datasetId}` : '/datasets'}>
        {data ? `Back to ${data.baseline.datasetName}` : 'Back to datasets'}
      </Link>
      <h1 className="text-2xl font-semibold tracking-tight">Compare evaluations</h1>
      {comparison.isPending && <p role="status" className="text-sm text-muted-foreground">Loading comparison…</p>}
      {comparison.isError && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        {status === 401 ? <Link className="underline" href="/login">Sign in to compare evaluations</Link> : comparison.error.message}
        {(!status || status >= 500) && <Button type="button" variant="outline" size="sm" onClick={() => void comparison.refetch()}>
          Try again
        </Button>}
      </div>}
      {data && (
        <>
          <ComparisonMetrics data={data} />
          {!data.sameScorers && <p className="rounded-md border bg-muted/40 p-3 text-sm">
            These evaluations use different scorer settings. Their scores and pass rates reflect different grading rules.
          </p>}
          <section aria-labelledby="comparison-items" className="space-y-3">
            <h2 id="comparison-items" className="text-lg font-semibold">Item changes</h2>
            {comparison.isPlaceholderData ? <p role="status" className="text-sm text-muted-foreground">Loading items…</p>
              : data.results.length === 0 ? <p className="text-sm text-muted-foreground">No items on this page.</p> : (
                <ul className="space-y-3">
                  {data.results.map((item, index) => <ComparisonItem key={item.datasetItemId} item={item} data={data} index={offset + index + 1} />)}
                </ul>
              )}
            {(offset > 0 || nextOffset !== null) && (
              <nav aria-label="Comparison item pages" className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-muted-foreground">Page {Math.floor(offset / evalReportPageSize) + 1}</p>
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={offset === 0 || comparison.isPlaceholderData}
                    onClick={() => setOffset(Math.max(0, offset - evalReportPageSize))}>Previous</Button>
                  <Button type="button" size="sm" variant="outline" disabled={nextOffset === null || comparison.isPlaceholderData}
                    onClick={() => { if (nextOffset !== null) setOffset(nextOffset); }}>Next</Button>
                </div>
              </nav>
            )}
          </section>
        </>
      )}
    </main>
  );
}
