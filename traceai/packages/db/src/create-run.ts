import {
  recordRunUpdate,
  recordStepUpdates,
  runEventColumns,
  stepEventColumns,
} from './run-events';
import { stepRuns, workflowRuns, type StepReplay } from './schema';
import type { RunTransaction } from './state-machine';

export type RunStepSeed = {
  nodeId: string;
  status: 'succeeded' | 'failed' | 'pending' | 'queued' | 'skipped';
  input?: unknown;
  snapshot?: Pick<typeof stepRuns.$inferInsert,
    'input' | 'inputCaptured' | 'output' | 'branch' | 'error' | 'startedAt' | 'finishedAt'>;
};

type NewRun = {
  workflowId: string;
  versionId: string;
  input: unknown;
  maxDurationMs?: number | undefined;
  replay?: StepReplay;
  evaluation?: { id: string; nodeId: string | null };
  steps: readonly RunStepSeed[];
};

export async function insertRun(
  tx: RunTransaction,
  { workflowId, versionId, input, maxDurationMs, replay, evaluation, steps }: NewRun,
) {
  const now = new Date();
  const triggerOnly = steps.length === 1 && steps[0]?.status === 'succeeded' && !replay;
  const [run] = await tx
    .insert(workflowRuns)
    .values({
      workflowId,
      workflowVersionId: versionId,
      status: triggerOnly ? 'succeeded' : 'queued',
      input,
      replay,
      evalRunId: evaluation?.id,
      evalNodeId: evaluation?.nodeId,
      maxDurationMs,
      startedAt: triggerOnly ? now : undefined,
      finishedAt: triggerOnly ? now : undefined,
    })
    .returning(runEventColumns);
  if (!run) throw new Error('Failed to create workflow run.');

  const rows = steps.map(({ nodeId, status, input: stepInput, snapshot }) => {
    const step = { runId: run.id, nodeId, iteration: 0, status };
    if (snapshot) return { ...step, ...snapshot };
    if (status === 'succeeded') {
      return { ...step, input, inputCaptured: true, output: input, startedAt: now, finishedAt: now };
    }
    if (status === 'queued') {
      return { ...step, input: stepInput, inputCaptured: stepInput !== undefined, queuedAt: now };
    }
    return { ...step, inputCaptured: false };
  });
  const inserted = await tx.insert(stepRuns).values(rows).returning(stepEventColumns);
  recordRunUpdate(tx, run);
  recordStepUpdates(tx, inserted);
  const readySteps = steps
    .filter(({ status }) => status === 'queued')
    .map(({ nodeId }) => ({ runId: run.id, nodeId, iteration: 0, attempt: 1 }));
  return { runId: run.id, readySteps };
}
