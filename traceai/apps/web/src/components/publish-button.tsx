'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ApiError, apiFetch } from '@/lib/api';
import { serializeGraph } from '@/lib/graph-serialize';
import { useGraphStore } from '@/stores/graph-store';

type PublishProgress = { evalRunId: string; baselineEvalRunId?: string | null };

export function PublishButton({ workflowId }: { workflowId: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const attempt = useRef<string | null>(null);
  const titleId = useId();
  const [publishing, setPublishing] = useState(false);
  const [version, setVersion] = useState<number>();
  const [errors, setErrors] = useState<string[]>([]);
  const [evaluation, setEvaluation] = useState<PublishProgress>();

  useEffect(() => () => request.current?.abort(), []);

  async function publish() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPublishing(true);
    setErrors([]);
    if (!attempt.current) setEvaluation(undefined);
    const { nodes, edges } = useGraphStore.getState();
    try {
      const send = (payload: { draftGraph: ReturnType<typeof serializeGraph> } | { evalRunId: string }) => apiFetch<
        { version: number } | PublishProgress
      >(
        `/api/v1/workflows/${encodeURIComponent(workflowId)}/publish`,
        { method: 'POST', signal: controller.signal, body: JSON.stringify(payload) },
      );
      let response = await send(attempt.current ? { evalRunId: attempt.current } : { draftGraph: serializeGraph(nodes, edges) });
      while ('evalRunId' in response) {
        controller.signal.throwIfAborted();
        attempt.current = response.evalRunId;
        setEvaluation(response);
        await new Promise((resolve) => window.setTimeout(resolve, 3_000));
        controller.signal.throwIfAborted();
        response = await send({ evalRunId: response.evalRunId });
      }
      controller.signal.throwIfAborted();
      attempt.current = null;
      setEvaluation(undefined);
      setVersion(response.version);
      dialog.current?.close();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError) {
        if ([400, 404, 409, 422].includes(error.status)) attempt.current = null;
        if (error.evalRunId) {
          const evalRunId = error.evalRunId;
          setEvaluation((known) => known?.evalRunId === evalRunId ? known : { evalRunId });
        }
      }
      if (error instanceof ApiError && error.problems.length > 0) {
        const labels = new Map(nodes.map(({ id, data }) => [id, String(data.label ?? id)]));
        setErrors(error.problems.map(({ message, nodeIds }) => {
          const names = nodeIds.map((id) => labels.get(id) ?? id).join(', ');
          return names ? `${names} — ${message}` : message;
        }));
      } else {
        setErrors([error instanceof ApiError ? error.message : 'Could not publish the workflow. Try again.']);
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPublishing(false);
    }
  }

  return (
    <>
      <span role="status" className="text-xs text-muted-foreground">
        {version !== undefined && `Published v${version}`}
      </span>
      <Button type="button" aria-haspopup="dialog" onClick={() => {
        dialog.current?.showModal();
      }}>
        Publish
      </Button>
      <dialog
        ref={dialog}
        aria-labelledby={titleId}
        className="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border bg-background p-5 text-foreground shadow-lg backdrop:bg-black/50"
      >
        <div className="space-y-4">
          <div className="space-y-1">
            <h2 id={titleId} className="text-lg font-semibold">Publish workflow</h2>
            <p className="text-sm text-muted-foreground">
              Save the current canvas as a new version for production runs.
            </p>
          </div>
          {evaluation && (
            <div className="space-y-1.5 text-sm">
              {publishing && <p role="status">Running the publish evaluation…</p>}
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                <Link href={`/evals/${encodeURIComponent(evaluation.evalRunId)}`} target="_blank" rel="noreferrer"
                  className="underline underline-offset-4">View evaluation report</Link>
                {evaluation.baselineEvalRunId && (
                  <Link href={`/evals/${encodeURIComponent(evaluation.baselineEvalRunId)}`} target="_blank" rel="noreferrer"
                    className="underline underline-offset-4">View baseline report</Link>
                )}
              </div>
            </div>
          )}
          {errors.length > 0 && (
            <ul role="alert" className="max-h-48 list-disc space-y-1 overflow-auto pl-4 text-sm text-destructive">
              {errors.map((message, index) => <li key={index}>{message}</li>)}
            </ul>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => dialog.current?.close()}>
              {publishing || evaluation ? 'Close' : 'Cancel'}
            </Button>
            <Button type="button" disabled={publishing} onClick={() => void publish()}>
              {publishing ? 'Publishing…' : 'Publish version'}
            </Button>
          </div>
        </div>
      </dialog>
    </>
  );
}
