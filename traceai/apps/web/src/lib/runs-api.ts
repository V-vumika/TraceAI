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

export function fetchRuns(workspaceId: string, filters: string, signal: AbortSignal) {
  const query = filters ? `?${filters}` : '';
  return apiFetch<{ runs: RunListRow[]; hasMore: boolean; costsAvailable: boolean }>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/runs${query}`,
    { signal, cache: 'no-store' },
  );
}
