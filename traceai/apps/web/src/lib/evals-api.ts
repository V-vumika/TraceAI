import { apiFetch } from './api';

type EvalStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export type EvalTarget = { workflowName: string; versionNumber: number | null };
type EvalListEntry = EvalTarget & { id: string; nodeId: string | null; status: EvalStatus; createdAt: string };

export type EvalResult = {
  datasetItemId: string;
  runId: string | null;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out';
  inputPreview: string;
  scores: { scorer: string; score: number; passed: boolean; reasoning?: string }[];
  passed: boolean | null;
  costUsd: string | null;
  latencyMs: number | null;
};

export type EvalSummary = {
  itemCount: number;
  finishedCount: number;
  gradedCount: number;
  passedCount: number;
  passRate: number | null;
  meanScore: number | null;
  costUsd: string | null;
  costCount: number;
  medianLatencyMs: number | null;
};

export type EvalReportHeader = EvalTarget & {
  datasetName: string;
  evalRun: { id: string; datasetId: string; nodeId: string | null; status: EvalStatus; createdAt: string };
  summary: EvalSummary;
};

export type EvalReportData = EvalReportHeader & {
  results: EvalResult[];
  nextOffset: number | null;
};

export type EvalComparisonItem = {
  datasetItemId: string;
  baseline: EvalResult | null;
  candidate: EvalResult | null;
} & (
  { change: 'improved' | 'regressed' | 'unchanged' } |
  { change: 'not_comparable'; reason: 'missing_item' | 'changed_item' | 'changed_scorers' | 'unfinished' | 'ungraded' }
);

export type EvalComparisonData = {
  baseline: EvalReportHeader;
  candidate: EvalReportHeader;
  sameScorers: boolean;
  results: EvalComparisonItem[];
  nextOffset: number | null;
};

type EvalItemDetails = { input: unknown; expectedOutput: unknown; output: unknown; hasExpectedOutput: boolean; hasOutput: boolean };

export const evalReportPageSize = 20;
export const evalPollMs = 5_000;

export function activeEval(status: EvalStatus | undefined) {
  return status === 'queued' || status === 'running';
}

export function evalTargetLabel(target: EvalTarget) {
  return `${target.workflowName} · ${target.versionNumber === null ? 'Saved version' : `v${target.versionNumber}`}`;
}

const evalPath = (evalRunId: string) => `/api/v1/evals/${encodeURIComponent(evalRunId)}`;

export function fetchDatasetEvals(datasetId: string, offset: number, signal: AbortSignal) {
  return apiFetch<{ evalRuns: EvalListEntry[]; nextOffset: number | null }>(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/evals?limit=5&offset=${offset}`,
    { signal, cache: 'no-store' },
  );
}

export function fetchEvalReport(evalRunId: string, offset: number, signal: AbortSignal) {
  return apiFetch<EvalReportData>(`${evalPath(evalRunId)}?limit=${evalReportPageSize}&offset=${offset}`, { signal, cache: 'no-store' });
}

export function fetchEvalComparison(a: string, b: string, offset: number, signal: AbortSignal) {
  const query = new URLSearchParams({ a, b, limit: String(evalReportPageSize), offset: String(offset) });
  return apiFetch<EvalComparisonData>(`/api/v1/evals/compare?${query}`, { signal, cache: 'no-store' });
}

export function fetchEvalItem(evalRunId: string, datasetItemId: string, signal: AbortSignal) {
  return apiFetch<EvalItemDetails>(`${evalPath(evalRunId)}/items/${encodeURIComponent(datasetItemId)}`, { signal, cache: 'no-store' });
}
