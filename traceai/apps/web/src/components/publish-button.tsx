'use client';

import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ApiError, apiFetch } from '@/lib/api';
import { serializeGraph } from '@/lib/graph-serialize';
import { useGraphStore } from '@/stores/graph-store';

export function PublishButton({ workflowId }: { workflowId: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const titleId = useId();
  const [publishing, setPublishing] = useState(false);
  const [version, setVersion] = useState<number>();
  const [errors, setErrors] = useState<string[]>([]);

  async function publish() {
    if (pending.current) return;
    pending.current = true;
    setPublishing(true);
    setErrors([]);
    const { nodes, edges } = useGraphStore.getState();
    try {
      const response = await apiFetch<{ version: number }>(
        `/api/v1/workflows/${encodeURIComponent(workflowId)}/publish`,
        { method: 'POST', body: JSON.stringify({ draftGraph: serializeGraph(nodes, edges) }) },
      );
      setVersion(response.version);
      dialog.current?.close();
    } catch (error) {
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
      pending.current = false;
      setPublishing(false);
    }
  }

  return (
    <>
      <span role="status" className="text-xs text-muted-foreground">
        {version !== undefined && `Published v${version}`}
      </span>
      <Button type="button" aria-haspopup="dialog" onClick={() => {
        setErrors([]);
        dialog.current?.showModal();
      }}>
        Publish
      </Button>
      <dialog
        ref={dialog}
        aria-labelledby={titleId}
        onCancel={(event) => { if (pending.current) event.preventDefault(); }}
        className="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border bg-background p-5 text-foreground shadow-lg backdrop:bg-black/50"
      >
        <div className="space-y-4">
          <div className="space-y-1">
            <h2 id={titleId} className="text-lg font-semibold">Publish workflow</h2>
            <p className="text-sm text-muted-foreground">
              Save the current canvas as a new version for production runs.
            </p>
          </div>
          {errors.length > 0 && (
            <ul role="alert" className="max-h-48 list-disc space-y-1 overflow-auto pl-4 text-sm text-destructive">
              {errors.map((message, index) => <li key={index}>{message}</li>)}
            </ul>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={publishing} onClick={() => dialog.current?.close()}>
              Cancel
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
