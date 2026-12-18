import {
  recordRunUpdate,
  recordStepUpdates,
  runEventColumns,
  stepEventColumns,
} from './run-events';
import { stepRuns, workflowRuns, type StepReplay } from './schema';
import type { RunTransaction } from './state-machine';

type NewRun = {
  workflowId: string;
  versionId: string;
  input: unknown;
  maxDurationMs?: number | undefined;
  replay?: StepReplay;
  steps: readonly {
    nodeId: string;
    status: 'succeeded' | 'pending' | 'queued' | 'skipped';
    input?: unknown;
  }[];
};

export async function insertRun(
  tx: RunTransaction,
  { workflowId, versionId, input, maxDurationMs, replay, steps }: NewRun,
) {
  const now = new Date();
  const triggerOnly = steps.length === 1 && !replay;
  const [run] = await tx
    .insert(workflowRuns)
    .values({
      workflowId,
      workflowVersionId: versionId,
      status: triggerOnly ? 'succeeded' : 'queued',
      input,
      replay,
      maxDurationMs,
      startedAt: triggerOnly ? now : undefined,
      finishedAt: triggerOnly ? now : undefined,
    })
    .returning(runEventColumns);
  if (!run) throw new Error('Failed to create workflow run.');

  const rows = steps.map(({ nodeId, status, input: stepInput }) => {
    const step = { runId: run.id, nodeId, iteration: 0, status };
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
