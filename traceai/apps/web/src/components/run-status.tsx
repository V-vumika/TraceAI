'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApiError } from '@/lib/api';
import { fetchRun, latestRunSteps, watchRun, type RunConnection } from '@/lib/run-stream';
import { RunCanvas } from '@/components/run-canvas';
import { RunNodeInspector } from '@/components/run-node-inspector';
import { RunTrace } from '@/components/run-trace';
import { cn } from '@/lib/utils';

const connectionLabel = {
  connecting: 'Connecting…',
  live: 'Live updates connected',
  reconnecting: 'Reconnecting…',
};

export function RunStatus({ runId }: { runId: string }) {
  const client = useQueryClient();
  const [connection, setConnection] = useState<RunConnection>('connecting');
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [inspected, setInspected] = useState<{ nodeId: string; stepId?: string } | null>(null);
  const inspectorTrigger = useRef<HTMLButtonElement>(null);
  const { data } = useQuery({
    queryKey: ['run', runId],
    queryFn: ({ signal }) => fetchRun(runId, signal),
    enabled: false,
  });
  const latestSteps = useMemo(() => latestRunSteps(data?.steps ?? []), [data?.steps]);
  const inspect = useCallback((nodeId: string, trigger: HTMLButtonElement, stepId?: string) => {
    inspectorTrigger.current = trigger;
    setInspected({ nodeId, stepId });
  }, []);
  const inspectedNode = data?.graph?.nodes.find((node) => node.id === inspected?.nodeId);
  const inspectedStep = inspected?.stepId
    ? data?.steps.find((step) => step.id === inspected.stepId)
    : inspected && latestSteps.get(inspected.nodeId);

  useEffect(
    () =>
      watchRun(runId, {
        snapshot: (snapshot) => {
          client.setQueryData(['run', runId], snapshot);
          setLoaded(true);
        },
        connection: setConnection,
        error: setError,
      }),
    [client, runId],
  );

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-6 py-10">
      <header className="space-y-2">
        <h1 className="text-2xl font-semibold">
          {data?.run.mode === 'test' ? 'Test run' : 'Workflow run'}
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
          <p role="status" className="text-sm text-muted-foreground">
            {connectionLabel[connection]}
          </p>
          {loaded && data && (
            <div className={cn('grid gap-4', inspected && 'lg:grid-cols-[minmax(0,1fr)_22rem]')}>
              <section aria-label="Run status" className="overflow-hidden rounded-lg border">
                <h2 className="border-b px-4 py-3 font-medium capitalize">
                  {data.run.status.replaceAll('_', ' ')}
                </h2>
                {data.graph?.nodes.length ? (
                  <RunCanvas
                    graph={data.graph}
                    steps={data.steps}
                    inspectedNodeId={inspected?.nodeId ?? null}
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
                  label={inspectedNode?.data.label || inspected.nodeId}
                  step={inspectedStep ?? undefined}
                  onClose={() => {
                    setInspected(null);
                    inspectorTrigger.current?.focus();
                  }}
                />
              )}
            </div>
          )}
          {loaded && data && <RunTrace runId={runId} />}
        </>
      )}
    </main>
  );
}
