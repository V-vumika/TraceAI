import { apiFetch } from '@/lib/api';

export type RunListRow = {
  id: string;
  workflowId: string;
  workflowName: string;
  status: string;
  createdAt: string;
  durationMs: number | null;
  costUsd: number | null;
};

export function fetchRuns(workspaceId: string, filters: string, cursor: string | undefined, signal: AbortSignal) {
  const query = new URLSearchParams(filters);
  if (cursor) query.set('cursor', cursor);
  const search = query.size ? `?${query}` : '';
  return apiFetch<{ runs: RunListRow[]; nextCursor: string | null; costsAvailable: boolean }>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/runs${search}`,
    { signal, cache: 'no-store' },
  );
}
