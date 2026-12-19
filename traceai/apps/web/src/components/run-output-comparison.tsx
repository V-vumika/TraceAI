'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { fetchRunStep, type RunSnapshot, type RunStep } from '@/lib/run-stream';
import { applyReplayToDraft } from '@/lib/runs-api';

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

export function RunOutputComparison({ runId, source, replayStep, status }: {
  runId: string;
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
  const apply = useMutation({ mutationFn: () => applyReplayToDraft(runId), retry: false });

  return (
    <section aria-label="Compare step outputs" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Compare step outputs</h2>
        {apply.data ? (
          <div className="flex flex-wrap items-center gap-2">
            <p role="status" className="text-sm text-muted-foreground">Replay changes saved to draft.</p>
            <Button asChild size="sm" variant="outline">
              <Link href={`/workflows/${encodeURIComponent(apply.data.workflowId)}`}>Open draft</Link>
            </Button>
          </div>
        ) : source.canApplyToDraft && (
          <Button type="button" size="sm" disabled={apply.isPending} onClick={() => apply.mutate()}>
            {apply.isPending ? 'Applying…' : 'Apply change to draft'}
          </Button>
        )}
      </div>
      {apply.isError && (
        <p role="alert" className="text-sm text-destructive">
          {apply.error instanceof ApiError ? apply.error.message : 'Could not apply the replay changes.'}
        </p>
      )}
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
