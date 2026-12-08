'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { ApiError } from '@/lib/api';
import { fetchRun, watchRun, type RunConnection } from '@/lib/run-stream';
import { RunCanvas } from '@/components/run-canvas';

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
  const { data } = useQuery({
    queryKey: ['run', runId],
    queryFn: ({ signal }) => fetchRun(runId, signal),
    enabled: false,
  });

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
        <h1 className="text-2xl font-semibold">Workflow run</h1>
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
            <section aria-label="Run status" className="overflow-hidden rounded-lg border">
              <h2 className="border-b px-4 py-3 font-medium capitalize">
                {data.run.status.replaceAll('_', ' ')}
              </h2>
              {data.graph?.nodes.length ? (
                <RunCanvas graph={data.graph} steps={data.steps} />
              ) : (
                <ul className="divide-y">
                  {data.steps.map((step) => (
                    <li key={step.id} className="flex justify-between gap-4 px-4 py-3 text-sm">
                      <span className="break-all">{step.nodeId}</span>
                      <span className="capitalize text-muted-foreground">
                        {step.status.replaceAll('_', ' ')}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </>
      )}
    </main>
  );
}
