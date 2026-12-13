'use client';

import Link from 'next/link';
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { RunSpanDetails } from '@/components/run-span-details';
import { ApiError } from '@/lib/api';
import type { fetchRunTrace, RunTraceSpan } from '@/lib/runs-api';
import { traceTimeline, traceTree } from '@/lib/trace-layout';
import { cn } from '@/lib/utils';

const timeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const quarters = [0, 25, 50, 75, 100] as const;

function timeLabel(ms: number, seconds = ms >= 1_000) {
  return seconds ? `${timeFormat.format(ms / 1_000)} s` : `${timeFormat.format(ms)} ms`;
}

type SpanSelection = {
  selectedId: string | null;
  selectedButton: RefObject<HTMLButtonElement | null>;
  select: (spanId: string, trigger: HTMLButtonElement) => void;
};

function SpanLabel({ span, selection }: { span: RunTraceSpan; selection: SpanSelection }) {
  return (
    <button type="button" aria-pressed={selection.selectedId === span.spanId}
      ref={selection.selectedId === span.spanId ? selection.selectedButton : undefined}
      aria-label={`Inspect ${span.name}${span.nodeType ? `, ${span.nodeType}` : ''}`}
      onClick={(event) => selection.select(span.spanId, event.currentTarget)}
      className="group min-w-0 cursor-pointer rounded-sm text-left focus-visible:outline-2 focus-visible:outline-ring">
      <span className="block truncate font-medium group-hover:underline group-aria-pressed:underline" title={span.name}>{span.name}</span>
      {span.nodeType && (
        <span className="block truncate text-xs text-muted-foreground" title={span.nodeId ?? undefined}>
          {span.nodeType}
        </span>
      )}
    </button>
  );
}

function SpanStatus({ status }: { status: RunTraceSpan['status'] }) {
  const error = status === 'error';
  return (
    <span className={cn(
      'inline-flex items-center gap-1.5 whitespace-nowrap text-xs',
      error ? 'font-medium text-destructive' : 'text-muted-foreground',
    )}>
      <span aria-hidden="true" className={cn('size-1.5 rounded-full', error ? 'bg-destructive' : 'bg-emerald-600 dark:bg-emerald-400')} />
      {error ? 'Error' : 'OK'}
    </span>
  );
}

function Waterfall({ spans, selection }: { spans: RunTraceSpan[]; selection: SpanSelection }) {
  const { durationMs, rows } = useMemo(() => traceTimeline(spans), [spans]);
  const ticks = durationMs ? quarters : [0];
  const seconds = durationMs >= 1_000;

  return (
    <div role="region" aria-label="Trace waterfall timeline" tabIndex={0}
      className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
      <table className="w-full min-w-[36rem] table-fixed text-left text-sm">
        <thead className="border-b bg-muted/60 text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="w-[32%] px-4 py-3 font-medium">Span</th>
            <th scope="col" className="px-3 font-medium">
              <span className="sr-only">Time since trace start</span>
              <div aria-hidden="true" className="relative h-4 font-mono tabular-nums">
                {ticks.map((tick) => (
                  <span key={tick} style={{ left: `${tick}%` }}
                    className={cn(
                      'absolute whitespace-nowrap',
                      tick === 100 ? '-translate-x-full' : tick !== 0 && '-translate-x-1/2',
                      (tick === 25 || tick === 75) && 'hidden sm:block',
                    )}>
                    {timeLabel(durationMs * tick / 100, seconds)}
                  </span>
                ))}
              </div>
            </th>
            <th scope="col" className="w-24 px-3 text-right font-medium">Duration</th>
            <th scope="col" className="w-20 px-4 font-medium">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map(({ span, offsetMs, offsetPercent, widthPercent }) => (
            <tr key={span.spanId} className={cn('hover:bg-muted/40', selection.selectedId === span.spanId && 'bg-muted/60')}>
              <th scope="row" className="px-4 py-2.5 font-normal"><SpanLabel span={span} selection={selection} /></th>
              <td className="px-3">
                <span className="sr-only">Starts {timeLabel(offsetMs)} after trace start</span>
                <div aria-hidden="true" className="relative h-6 overflow-hidden rounded-sm border-r border-border/70">
                  {ticks.slice(0, -1).map((tick) => (
                    <span key={tick} className="absolute inset-y-0 border-l border-border/80" style={{ left: `${tick}%` }} />
                  ))}
                  <span
                    title={`+${timeLabel(offsetMs)} · ${timeLabel(span.durationMs)}`}
                    className={cn('absolute inset-y-1.5 min-w-0.5 rounded-full', span.status === 'error' ? 'bg-destructive' : 'bg-sky-600 dark:bg-sky-400')}
                    style={{ left: `min(${offsetPercent}%, calc(100% - 2px))`, width: `${widthPercent}%` }}
                  />
                </div>
              </td>
              <td className="px-3 text-right font-mono text-xs whitespace-nowrap tabular-nums">{timeLabel(span.durationMs)}</td>
              <td className="px-4"><SpanStatus status={span.status} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type SpanTreeProps = {
  spans: RunTraceSpan[];
  collapsed: ReadonlySet<string>;
  toggleBranch: (spanId: string) => void;
  selection: SpanSelection;
};

function SpanTree({ spans, collapsed, toggleBranch, selection }: SpanTreeProps) {
  const rows = useMemo(() => traceTree(spans), [spans]);
  const visible: typeof rows = [];
  let hiddenBelow = Infinity;
  for (const row of rows) {
    if (row.depth > hiddenBelow) continue;
    hiddenBelow = collapsed.has(row.span.spanId) ? row.depth : Infinity;
    visible.push(row);
  }

  return (
    <ul aria-label="Trace span tree" className="divide-y text-sm">
      {visible.map(({ span, depth, hasChildren }) => (
        <li key={span.spanId} className={cn(
          'grid grid-cols-[minmax(0,1fr)_5.25rem_3.5rem] items-center gap-2 px-4 py-2.5 hover:bg-muted/40',
          selection.selectedId === span.spanId && 'bg-muted/60',
        )}>
          <div className="flex min-w-0 items-center gap-1.5" style={{ marginInlineStart: `min(${depth * 18}px, 35%)` }}>
            {hasChildren ? (
              <Button type="button" variant="ghost" size="icon-xs"
                aria-expanded={!collapsed.has(span.spanId)}
                aria-label={`${collapsed.has(span.spanId) ? 'Expand' : 'Collapse'} ${span.name}`}
                onClick={() => toggleBranch(span.spanId)}>
                <span aria-hidden="true">{collapsed.has(span.spanId) ? '▸' : '▾'}</span>
              </Button>
            ) : <span aria-hidden="true" className="size-6 shrink-0" />}
            <span className="sr-only">Level {depth + 1}</span>
            <SpanLabel span={span} selection={selection} />
          </div>
          <span className="text-right font-mono text-xs whitespace-nowrap tabular-nums">{timeLabel(span.durationMs)}</span>
          <span className="justify-self-end"><SpanStatus status={span.status} /></span>
        </li>
      ))}
    </ul>
  );
}

export type TraceSelection = { spanId: string; focusRow: boolean };

type RunTraceProps = {
  runId: string;
  trace: UseQueryResult<Awaited<ReturnType<typeof fetchRunTrace>>>;
  selected: TraceSelection | null;
  collapsed: ReadonlySet<string>;
  onToggleBranch: (spanId: string) => void;
  onSelectSpan: SpanSelection['select'];
  onCloseSpan: (heading: HTMLHeadingElement | null) => void;
  linkedNode?: { label: string; view: () => void } | undefined;
};

export function RunTrace({
  runId, trace, selected, collapsed, onToggleBranch, onSelectSpan, onCloseSpan, linkedNode,
}: RunTraceProps) {
  const heading = useId();
  const traceHeading = useRef<HTMLHeadingElement>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState<'Waterfall' | 'Tree'>('Waterfall');
  const spans = trace.data?.spans;
  const span = spans?.find((span) => span.spanId === selected?.spanId);
  const selection: SpanSelection = {
    selectedId: selected?.spanId ?? null,
    selectedButton,
    select: onSelectSpan,
  };

  useEffect(() => {
    if (selected?.focusRow) selectedButton.current?.focus();
  }, [selected]);

  return (
    <section aria-labelledby={heading} className="min-w-0 overflow-hidden rounded-lg border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <div className="flex items-baseline gap-2.5">
          <h2 id={heading} ref={traceHeading} tabIndex={-1} className="font-medium">Trace</h2>
          {spans && !trace.isError && (
            <p className="text-sm text-muted-foreground">{spans.length} {spans.length === 1 ? 'span' : 'spans'}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <div role="group" aria-label="Trace view" className="flex rounded-lg bg-muted p-0.5">
            {(['Waterfall', 'Tree'] as const).map((option) => (
              <Button key={option} type="button" size="sm" variant="ghost" aria-pressed={view === option}
                className={cn(view === option && 'bg-background text-foreground shadow-sm hover:bg-background')}
                onClick={() => setView(option)}>
                {option}
              </Button>
            ))}
          </div>
          <Button type="button" size="sm" variant="outline" disabled={trace.isFetching} onClick={() => void trace.refetch()}>
            Refresh trace
          </Button>
        </div>
      </header>
      {trace.isPending ? (
        <p role="status" className="p-4 text-sm text-muted-foreground">Loading trace…</p>
      ) : trace.isError ? (
        <p role="alert" className="p-4 text-sm">
          {trace.error instanceof ApiError && trace.error.status === 401
            ? <Link href="/login" className="underline">Sign in to view the trace</Link>
            : 'Could not load the trace. Try refreshing it.'}
        </p>
      ) : spans?.length ? (
        view === 'Waterfall'
          ? <Waterfall spans={spans} selection={selection} />
          : <SpanTree spans={spans} collapsed={collapsed} toggleBranch={onToggleBranch} selection={selection} />
      ) : (
        <p role="status" className="p-4 text-sm text-muted-foreground">No spans available. Refresh to check for new spans.</p>
      )}
      {span && !trace.isError && (
        <RunSpanDetails key={span.spanId} runId={runId} span={span} focusDetails={!selected?.focusRow}
          linkedNode={linkedNode} close={() => onCloseSpan(traceHeading.current)} />
      )}
    </section>
  );
}
