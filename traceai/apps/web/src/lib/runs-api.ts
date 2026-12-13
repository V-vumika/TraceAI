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

export type RunTraceSpan = {
  spanId: string;
  parentSpanId: string | null;
  nodeId: string | null;
  nodeType: string | null;
  name: string;
  kind: 'run' | 'step' | 'http' | 'llm' | 'custom';
  status: 'ok' | 'error';
  startTime: string;
  endTime: string;
  durationMs: number;
  attempt: number;
};

export function fetchRunTrace(runId: string, signal: AbortSignal) {
  return apiFetch<{ runId: string; traceId: string; spans: RunTraceSpan[] }>(
    `/api/v1/runs/${encodeURIComponent(runId)}/trace`,
    { signal, cache: 'no-store' },
  );
}

export function fetchRuns(workspaceId: string, filters: string, cursor: string | undefined, signal: AbortSignal) {
  const query = new URLSearchParams(filters);
  if (cursor) query.set('cursor', cursor);
  const search = query.size ? `?${query}` : '';
  return apiFetch<{ runs: RunListRow[]; nextCursor: string | null; costsAvailable: boolean }>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/runs${search}`,
    { signal, cache: 'no-store' },
  );
}
