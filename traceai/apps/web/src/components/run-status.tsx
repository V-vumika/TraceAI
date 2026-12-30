'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApiError } from '@/lib/api';
import { failedRunStep, fetchRun, latestRunSteps, watchRun, type RunConnection, type RunStep } from '@/lib/run-stream';
import { RunAddToDataset } from '@/components/run-add-to-dataset';
import { RunCanvas, type RunCanvasFocus } from '@/components/run-canvas';
import { RunNodeInspector } from '@/components/run-node-inspector';
import { RunOutputComparison } from '@/components/run-output-comparison';
import { RunTrace, type TraceSelection } from '@/components/run-trace';
import { Button } from '@/components/ui/button';
import { fetchRunTrace } from '@/lib/runs-api';
import { llmSpanForStep, nodeForSpan, spanAncestorIds, spanForStep } from '@/lib/trace-links';
import { cn } from '@/lib/utils';

const connectionLabel = {
  connecting: 'Connecting…',
  live: 'Live updates connected',
  reconnecting: 'Reconnecting…',
};
const datasetRunStatuses = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);

export function RunStatus({ runId }: { runId: string }) {
  const client = useQueryClient();
  const [connection, setConnection] = useState<RunConnection>('connecting');
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [inspected, setInspected] = useState<{ nodeId: string; stepId?: string } | null>(null);
  const [selection, setSelection] = useState<TraceSelection | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [canvasFocus, setCanvasFocus] = useState<RunCanvasFocus | null>(null);
  const hasInspected = useRef(false);
  const inspectorTrigger = useRef<HTMLButtonElement>(null);
  const failureTrigger = useRef<HTMLButtonElement>(null);
  const spanTrigger = useRef<HTMLButtonElement>(null);
  const { data } = useQuery({
    queryKey: ['run', runId],
    queryFn: ({ signal }) => fetchRun(runId, signal),
    enabled: false,
  });
  const trace = useQuery({
    queryKey: ['run-trace', runId],
    queryFn: ({ signal }) => fetchRunTrace(runId, signal),
    enabled: loaded && !error,
    retry: false,
  });
  const spansById = useMemo(() => new Map(
    (trace.data?.spans ?? []).map((span) => [span.spanId, span]),
  ), [trace.data?.spans]);
  const stepNodes = useMemo(() => {
    const nodes = new Map<string, string>();
    for (const step of data?.steps ?? []) {
      if (step.spanId) nodes.set(step.spanId, step.nodeId);
    }
    return nodes;
  }, [data?.steps]);
  const latestSteps = useMemo(() => latestRunSteps(data?.steps ?? []), [data?.steps]);
  const failure = data && failedRunStep(data);
  const replaySource = data?.replaySource;
  const inspect = useCallback((nodeId: string, trigger: HTMLButtonElement, stepId?: string) => {
    hasInspected.current = true;
    inspectorTrigger.current = trigger;
    setCanvasFocus(null);
    setInspected({ nodeId, stepId });
  }, []);
  const inspectFailure = useCallback((step: RunStep, trigger?: HTMLButtonElement) => {
    hasInspected.current = true;
    inspectorTrigger.current = trigger ?? null;
    setInspected({ nodeId: step.nodeId, stepId: step.id });
    setCanvasFocus({ nodeId: step.nodeId, focusButton: false });
  }, []);
  const inspectedNode = data?.graph?.nodes.find((node) => node.id === inspected?.nodeId);
  const inspectedStep = inspected?.stepId
    ? data?.steps.find((step) => step.id === inspected.stepId)
    : inspected && latestSteps.get(inspected.nodeId);
  const inspectedSpan = inspectedStep && !trace.isError && spanForStep(inspectedStep, data?.steps ?? [], spansById);
  const promptSpan = inspectedSpan && llmSpanForStep(inspectedSpan, spansById);
  const selectedSpan = selection && !trace.isError ? spansById.get(selection.spanId) : undefined;
  const linkedNodeId = selectedSpan ? nodeForSpan(selectedSpan, spansById, stepNodes) : null;
  const linkedNode = data?.graph?.nodes.find((node) => node.id === linkedNodeId);

  function viewInspectedSpan(trigger: HTMLButtonElement) {
    if (!inspectedSpan) return;
    spanTrigger.current = trigger;
    setCollapsed((previous) => {
      const next = new Set(previous);
      for (const id of spanAncestorIds(inspectedSpan, spansById)) next.delete(id);
      return next;
    });
    setSelection({ spanId: inspectedSpan.spanId, focusRow: true });
  }

  useEffect(
    () =>
      watchRun(runId, {
        snapshot: (snapshot) => {
          client.setQueryData(['run', runId], snapshot);
          setLoaded(true);
          if (!hasInspected.current && !snapshot.replaySource) {
            const failed = failedRunStep(snapshot);
            if (failed) inspectFailure(failed);
          }
        },
        connection: setConnection,
        error: setError,
      }),
    [client, inspectFailure, runId],
  );

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-6 py-10">
      <header className="space-y-2">
        <h1 className="text-2xl font-semibold">
          {data?.run.mode === 'replay' ? 'Replay run' : data?.run.mode === 'test' ? 'Test run' : 'Workflow run'}
        </h1>
        <p className="break-all font-mono text-sm text-muted-foreground">{runId}</p>
      </header>
      {error ? (
        <p role="alert" className="text-sm">
          {error.status === 401 ? (
            <Link className="underline" href="/login">
              Sign in to view this run
            </Link>
          ) : (
            'Run unavailable.'
          )}
        </p>
      ) : (
        <>
          <p role="status" className={connection === 'live' ? 'text-sm font-medium text-blue-800' : 'text-sm text-muted-foreground'}>
            {connectionLabel[connection]}
          </p>
          {data && replaySource && (
            <RunOutputComparison
              runId={runId}
              source={replaySource}
              replayStep={latestSteps.get(replaySource.nodeId)}
              status={data.run.status}
            />
          )}
          {loaded && data && (
            <div className={cn('grid gap-4', inspected && 'lg:grid-cols-[minmax(0,1fr)_22rem]')}>
              <section aria-label="Run status" className="overflow-hidden rounded-lg border">
                <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
                  <h2 className="font-medium capitalize">{data.run.status.replaceAll('_', ' ')}</h2>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {failure && (
                      <Button ref={failureTrigger} type="button" variant="outline" size="sm"
                        onClick={(event) => inspectFailure(failure, event.currentTarget)}>
                        Inspect failed step
                      </Button>
                    )}
                    {data.run.workspaceId && datasetRunStatuses.has(data.run.status) && (
                      <RunAddToDataset workspaceId={data.run.workspaceId} source={{ runIds: [runId] }}
                        canMarkExpected={data.run.status === 'succeeded' || data.run.hasRecordedOutput === true} />
                    )}
                  </div>
                </header>
                {data.graph?.nodes.length ? (
                  <RunCanvas
                    graph={data.graph}
                    steps={data.steps}
                    inspectedNodeId={inspected?.nodeId ?? null}
                    linkedNodeId={linkedNode?.id ?? null}
                    focusRequest={canvasFocus}
                    onInspect={inspect}
                  />
                ) : (
                  <ul className="divide-y">
                    {data.steps.map((step) => (
                      <li key={step.id}>
                        <button
                          type="button"
                          aria-expanded={inspected?.stepId === step.id}
                          onClick={(event) => inspect(step.nodeId, event.currentTarget, step.id)}
                          className="flex w-full cursor-pointer justify-between gap-4 px-4 py-3 text-left text-sm hover:bg-muted"
                        >
                          <span className="break-all">{step.nodeId}</span>
                          <span className="capitalize text-muted-foreground">
                            {step.status.replaceAll('_', ' ')}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              {inspected && (
                <RunNodeInspector
                  key={inspected.stepId ?? inspected.nodeId}
                  runId={runId}
                  workspaceId={data.run.workspaceId}
                  label={inspectedNode?.data.label || inspected.nodeId}
                  step={inspectedStep ?? undefined}
                  nodeType={inspectedNode?.data.nodeType}
                  promptSpanId={promptSpan ? promptSpan.spanId : undefined}
                  traceFetching={trace.isFetching}
                  refreshTrace={() => { void trace.refetch(); }}
                  viewSpan={inspectedSpan ? viewInspectedSpan : undefined}
                  onClose={() => {
                    setInspected(null);
                    setCanvasFocus(null);
                    if (inspectorTrigger.current?.isConnected) inspectorTrigger.current.focus();
                    else failureTrigger.current?.focus();
                  }}
                />
              )}
            </div>
          )}
          {loaded && data && (
            <RunTrace
              runId={runId}
              trace={trace}
              selected={selection}
              collapsed={collapsed}
              onToggleBranch={(id) => setCollapsed((previous) => {
                const next = new Set(previous);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              })}
              onSelectSpan={(spanId, trigger) => {
                spanTrigger.current = trigger;
                setSelection({ spanId, focusRow: false });
              }}
              onCloseSpan={(heading) => {
                setSelection(null);
                if (spanTrigger.current?.isConnected) spanTrigger.current.focus();
                else heading?.focus();
              }}
              linkedNode={linkedNode && {
                label: linkedNode.data.label || linkedNode.data.nodeType,
                view: () => setCanvasFocus({ nodeId: linkedNode.id }),
              }}
            />
          )}
        </>
      )}
    </main>
  );
}
