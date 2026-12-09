'use client';

import { useQuery } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { fetchWorkflowVersions, type WorkflowVersion } from '@/lib/workflows-api';

const publishedAt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function VersionHistory({
  workflowId,
  onRestore,
}: {
  workflowId: string;
  onRestore: (versionId: string) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<WorkflowVersion>();
  const [restoring, setRestoring] = useState(false);
  const [restored, setRestored] = useState<number>();
  const [error, setError] = useState('');
  const history = useQuery({
    queryKey: ['workflow-versions', workflowId],
    queryFn: ({ signal }) => fetchWorkflowVersions(workflowId, signal),
    enabled: open,
    retry: false,
  });

  async function restore() {
    if (!selected || pending.current) return;
    pending.current = true;
    setRestoring(true);
    setError('');
    try {
      await onRestore(selected.id);
      setRestored(selected.version);
      dialog.current?.close();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Could not restore the draft. Try again.');
    } finally {
      pending.current = false;
      setRestoring(false);
    }
  }

  return (
    <>
      {restored !== undefined && (
        <span role="status" className="text-xs text-muted-foreground">Draft restored from v{restored}</span>
      )}
      <Button
        type="button"
        variant="outline"
        aria-haspopup="dialog"
        onClick={() => { dialog.current?.showModal(); setOpen(true); }}
      >
        Version history
      </Button>
      <dialog
        ref={dialog}
        aria-labelledby={titleId}
        onCancel={(event) => { if (pending.current) event.preventDefault(); }}
        onClose={() => { setOpen(false); setSelected(undefined); setError(''); }}
        className="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border bg-background p-5 text-foreground shadow-lg backdrop:bg-black/50"
      >
        <div className="space-y-4">
          <h2 id={titleId} className="text-lg font-semibold">
            {selected ? `Restore version ${selected.version}` : 'Version history'}
          </h2>
          {selected ? (
            <>
              <p className="text-sm text-muted-foreground">
                This replaces your current draft with version {selected.version}. Publish the restored draft when you want to use it for production runs.
              </p>
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" disabled={restoring} onClick={() => { setSelected(undefined); setError(''); }}>
                  Back
                </Button>
                <Button type="button" disabled={restoring} onClick={() => void restore()}>
                  {restoring ? 'Restoring…' : 'Restore as draft'}
                </Button>
              </div>
            </>
          ) : (
            <>
              {history.isPending && <p role="status" className="text-sm text-muted-foreground">Loading versions…</p>}
              {history.isError && (
                <div className="space-y-2">
                  <p role="alert" className="text-sm text-destructive">{history.error.message}</p>
                  <Button type="button" variant="outline" onClick={() => void history.refetch()}>Retry</Button>
                </div>
              )}
              {history.data?.versions.length === 0 && (
                <p className="text-sm text-muted-foreground">No published versions yet.</p>
              )}
              {!!history.data?.versions.length && (
                <ul className="max-h-72 divide-y overflow-auto rounded-md border">
                  {history.data.versions.map((version) => (
                    <li key={version.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                      <div>
                        <p className="text-sm font-medium">Version {version.version}</p>
                        <time dateTime={version.createdAt} className="text-xs text-muted-foreground">
                          {publishedAt.format(new Date(version.createdAt))}
                        </time>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Restore version ${version.version} as draft`}
                        onClick={() => setSelected(version)}
                      >
                        Restore
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex justify-end">
                <Button type="button" variant="outline" onClick={() => dialog.current?.close()}>Close</Button>
              </div>
            </>
          )}
        </div>
      </dialog>
    </>
  );
}
