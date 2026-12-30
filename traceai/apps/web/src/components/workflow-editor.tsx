'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { NodeConfigPanel } from '@/components/node-config-panel';
import { NodePalette } from '@/components/node-palette';
import { PublishButton } from '@/components/publish-button';
import { VersionHistory } from '@/components/version-history';
import { WorkflowCanvas } from '@/components/workflow-canvas';
import { workflowTemplates } from '@traceai/nodes';
import { TestRunButton } from '@/components/test-run-button';
import {
  ApiError,
  apiFetch,
  type SaveDraftResponse,
  type WorkflowResponse,
} from '@/lib/api';
import { createDraftAutosave, type DraftSaveStatus } from '@/lib/draft-autosave';
import { deserializeGraph, serializeGraph } from '@/lib/graph-serialize';
import { restoreWorkflowVersion } from '@/lib/workflows-api';
import { useGraphStore } from '@/stores/graph-store';

const statusText: Record<DraftSaveStatus, string> = {
  saved: 'Saved',
  unsaved: 'Unsaved changes',
  saving: 'Saving...',
  error: 'Save failed, retrying...',
  restoring: 'Restoring draft...',
};

function currentSnapshot() {
  const { nodes, edges } = useGraphStore.getState();
  return JSON.stringify(serializeGraph(nodes, edges));
}

function CenteredMessage({ text }: { text: string }) {
  return (
    <div className="flex h-screen items-center justify-center text-sm text-muted-foreground">
      {text}
    </div>
  );
}

export function WorkflowEditor({
  workflowId,
  templateSlug,
}: {
  workflowId: string;
  templateSlug?: string | undefined;
}) {
  const template = workflowTemplates.find((item) => item.slug === templateSlug);
  const router = useRouter();
  const loadGraph = useGraphStore((state) => state.loadGraph);

  const [status, setStatus] = useState<DraftSaveStatus>('saved');
  const initialSnapshot = useRef('');
  const autosave = useRef<ReturnType<typeof createDraftAutosave> | null>(null);

  const query = useQuery({
    queryKey: ['workflow', workflowId],
    queryFn: async ({ signal }) => {
      const response = await apiFetch<WorkflowResponse>(
        `/workflows/${workflowId}`,
        { signal },
      );
      const { nodes, edges } = deserializeGraph(response.workflow.draftGraph);
      initialSnapshot.current = JSON.stringify(serializeGraph(nodes, edges));
      loadGraph(nodes, edges);
      return response;
    },
    // The store is the source of truth while editing. Never reload from the
    // server on focus, and drop the cache on leave so every visit loads fresh.
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });

  const isReady = query.isSuccess;
  const unauthorized =
    query.error instanceof ApiError && query.error.status === 401;

  useEffect(() => {
    if (unauthorized) router.replace('/login');
  }, [unauthorized, router]);

  useEffect(() => {
    if (!isReady) return;
    const draft = createDraftAutosave({
      initialSnapshot: initialSnapshot.current,
      currentSnapshot,
      onStatus: setStatus,
      async saveSnapshot(snapshot) {
        await apiFetch<SaveDraftResponse>(`/workflows/${workflowId}/draft`, {
          method: 'PATCH',
          body: `{"graph":${snapshot}}`,
        });
      },
    });
    autosave.current = draft;
    const unsubscribe = useGraphStore.subscribe(draft.changed);
    draft.changed();
    return () => {
      unsubscribe();
      autosave.current = null;
      draft.dispose();
    };
  }, [isReady, workflowId]);

  async function restoreVersion(versionId: string) {
    if (!autosave.current) throw new Error('The workflow is still loading.');
    await autosave.current.restore(
      () => restoreWorkflowVersion(versionId),
      ({ draftGraph }) => {
        const { nodes, edges } = deserializeGraph(draftGraph);
        loadGraph(nodes, edges);
      },
    );
  }

  if (query.isPending) {
    return <CenteredMessage text="Loading workflow..." />;
  }

  if (query.isError) {
    const notFound =
      query.error instanceof ApiError && query.error.status === 404;
    const text = unauthorized
      ? 'Redirecting to login...'
      : notFound
        ? 'Workflow not found.'
        : query.error.message;
    return <CenteredMessage text={text} />;
  }

  return (
    <div className="relative flex h-screen w-full">
      <NodePalette />
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-card px-3 py-2.5">
          <p role="status" className="min-w-0 break-words text-sm font-medium">
            {query.data.workflow.name} ·{' '}
            <span className={status === 'saved' ? 'text-blue-800' : status === 'error' ? 'text-destructive' : 'text-muted-foreground'}>
              {statusText[status]}
            </span>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <VersionHistory key={workflowId} workflowId={workflowId} onRestore={restoreVersion} />
            <TestRunButton workflowId={workflowId} sampleInput={template?.sampleInput} />
            <PublishButton key={`publish-${workflowId}`} workflowId={workflowId} />
          </div>
        </div>
        <div className="min-h-0 flex-1">
          <WorkflowCanvas />
        </div>
      </div>
      <NodeConfigPanel />
    </div>
  );
}
