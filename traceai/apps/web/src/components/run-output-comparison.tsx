'use client';

import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { fetchRunStep, type RunSnapshot, type RunStep } from '@/lib/run-stream';

function Output({ step }: { step?: RunStep | undefined }) {
  const value = step?.output;
  if (value != null || (step?.status === 'succeeded' && value === null)) {
    return (
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 text-sm [overflow-wrap:anywhere]">
        {typeof value === 'string' && value.length > 0 ? value : JSON.stringify(value, null, 2)}
      </pre>
    );
  }
  return (
    <>
      <p className="text-sm text-muted-foreground">No output recorded.</p>
      {step?.error != null && (
        <pre aria-label="Step error" className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 text-sm text-destructive [overflow-wrap:anywhere]">
          {typeof step.error === 'string' ? step.error : JSON.stringify(step.error, null, 2)}
        </pre>
      )}
    </>
  );
}

export function RunOutputComparison({ source, replayStep, status }: {
  source: NonNullable<RunSnapshot['replaySource']>;
  replayStep?: RunStep | undefined;
  status: string;
}) {
  const original = useQuery({
    queryKey: ['run-step', source.runId, source.stepId],
    queryFn: ({ signal }) => fetchRunStep(source.runId, source.stepId, signal),
    retry: false,
  });
  const replayPending = ['queued', 'running', 'waiting'].includes(status);

  return (
    <section aria-label="Compare step outputs" className="space-y-3">
      <h2 className="text-lg font-semibold">Compare step outputs</h2>
      <div className="grid gap-3 md:grid-cols-2">
        <section aria-label="Original output" className="min-w-0 space-y-2 rounded-lg border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium">Original output</h3>
            <Button asChild size="sm" variant="ghost">
              <Link href={`/runs/${encodeURIComponent(source.runId)}`}>Open original run</Link>
            </Button>
          </div>
          {original.isPending && <p role="status" className="text-sm text-muted-foreground">Loading original output…</p>}
          {original.isError && (
            <>
              <p role="alert" className="text-sm text-destructive">Original output is unavailable.</p>
              <Button type="button" size="sm" variant="outline" disabled={original.isFetching} onClick={() => { void original.refetch(); }}>
                Retry original output
              </Button>
            </>
          )}
          {original.isSuccess && <Output step={original.data} />}
        </section>
        <section aria-label="Replay output" className="min-w-0 space-y-2 rounded-lg border p-4">
          <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium">Replay output</h3>
            <p role="status" className="text-sm text-muted-foreground first-letter:uppercase">
              {replayPending ? `Waiting for replay output (${status}).` : status.replaceAll('_', ' ')}
            </p>
          </div>
          {!replayPending && <Output step={replayStep} />}
        </section>
      </div>
    </section>
  );
}
