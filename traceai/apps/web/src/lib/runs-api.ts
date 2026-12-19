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

export type RunSpanDetail = RunTraceSpan & {
  input: string | null;
  output: string | null;
  provider: string | null;
  model: string | null;
  inputTokens: string | null;
  outputTokens: string | null;
  costUsd: number | null;
  errorType: string | null;
  errorMessage: string | null;
  contentUnavailable: boolean;
};

export function fetchRunSpan(runId: string, spanId: string, signal: AbortSignal) {
  return apiFetch<{ span: RunSpanDetail }>(
    `/api/v1/runs/${encodeURIComponent(runId)}/trace/spans/${encodeURIComponent(spanId)}`,
    { signal, cache: 'no-store' },
  );
}

export function fetchRunTrace(runId: string, signal: AbortSignal) {
  return apiFetch<{ runId: string; traceId: string; spans: RunTraceSpan[] }>(
    `/api/v1/runs/${encodeURIComponent(runId)}/trace`,
    { signal, cache: 'no-store' },
  );
}

export type StepReplayRequest = {
  configOverrides?: Record<string, unknown>;
  safeMode: boolean;
};

export function replayStep(stepId: string, request: StepReplayRequest) {
  return apiFetch<{ runId: string }>(`/api/v1/steps/${encodeURIComponent(stepId)}/replay`, {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

export function replayFromStep(runId: string, nodeId: string, stepId: string, request: StepReplayRequest) {
  return apiFetch<{ runId: string }>(
    `/api/v1/runs/${encodeURIComponent(runId)}/replay-from/${encodeURIComponent(nodeId)}`,
    { method: 'POST', body: JSON.stringify({ ...request, stepId }) },
  );
}

export function applyReplayToDraft(runId: string) {
  return apiFetch<{ workflowId: string; nodeId: string; updatedAt: string }>(
    `/api/v1/runs/${encodeURIComponent(runId)}/apply-to-draft`,
    { method: 'POST', body: '{}' },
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
