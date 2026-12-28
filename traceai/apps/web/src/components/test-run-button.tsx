'use client';

import { useId, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { ApiError, apiFetch } from '@/lib/api';
import { serializeGraph } from '@/lib/graph-serialize';
import { useGraphStore } from '@/stores/graph-store';

export function TestRunButton({
  workflowId,
  sampleInput,
}: {
  workflowId: string;
  sampleInput?: Record<string, unknown> | undefined;
}) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const titleId = useId();
  const inputId = useId();
  const [sample, setSample] = useState(() => JSON.stringify(sampleInput ?? {}, null, 2));
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;

    try {
      JSON.parse(sample);
    } catch {
      setError('Enter valid JSON for the sample input.');
      return;
    }

    pending.current = true;
    setStarting(true);
    setError('');
    const { nodes, edges } = useGraphStore.getState();
    try {
      const graph = JSON.stringify(serializeGraph(nodes, edges));
      // The sample is already JSON. Send it without re-encoding its numbers.
      const { runId } = await apiFetch<{ runId: string }>(
        `/api/v1/workflows/${encodeURIComponent(workflowId)}/test-runs`,
        { method: 'POST', body: `{"input":${sample},"draftGraph":${graph}}` },
      );
      router.push(`/runs/${encodeURIComponent(runId)}`);
    } catch (cause) {
      pending.current = false;
      setStarting(false);
      setError(cause instanceof ApiError ? cause.message : 'Could not start the test run. Try again.');
    }
  }

  return (
    <>
      <Button
        type="button"
        aria-haspopup="dialog"
        className="pointer-events-auto"
        onClick={() => dialog.current?.showModal()}
      >
        Test run
      </Button>
      <dialog
        ref={dialog}
        aria-labelledby={titleId}
        onCancel={(event) => { if (pending.current) event.preventDefault(); }}
        className="pointer-events-auto m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border bg-background p-5 text-foreground shadow-lg backdrop:bg-black/50"
      >
        <form onSubmit={start} className="space-y-4">
          <div className="space-y-1">
            <h2 id={titleId} className="text-lg font-semibold">Test run</h2>
            <p className="text-sm text-muted-foreground">
              {sampleInput
                ? 'Edit the example or run it as shown.'
                : 'Run the current draft with sample input.'}{' '}
              Configured nodes can call external services.
            </p>
          </div>
          <div className="space-y-2">
            <label htmlFor={inputId} className="text-sm font-medium">Sample input (JSON)</label>
            <textarea
              id={inputId}
              rows={6}
              spellCheck={false}
              readOnly={starting}
              value={sample}
              onChange={(event) => { setSample(event.target.value); setError(''); }}
              className="block w-full resize-y rounded-md border border-input bg-background p-2 font-mono text-sm focus-visible:outline-2 focus-visible:outline-ring"
            />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={starting} onClick={() => dialog.current?.close()}>
              Cancel
            </Button>
            <Button type="submit" disabled={starting}>
              {starting ? 'Starting…' : 'Start test run'}
            </Button>
          </div>
        </form>
      </dialog>
    </>
  );
}
