import {
  recordRunUpdate,
  recordStepUpdates,
  runEventColumns,
  stepEventColumns,
} from './run-events';
import { stepRuns, workflowRuns } from './schema';
import type { RunTransaction } from './state-machine';

type NewRun = {
  workflowId: string;
  versionId: string;
  input: unknown;
  maxDurationMs?: number | undefined;
  steps: readonly { nodeId: string; status: 'succeeded' | 'pending' | 'queued' | 'skipped' }[];
};

export async function insertRun(
  tx: RunTransaction,
  { workflowId, versionId, input, maxDurationMs, steps }: NewRun,
) {
  const now = new Date();
  const triggerOnly = steps.length === 1;
  const [run] = await tx
    .insert(workflowRuns)
    .values({
      workflowId,
      workflowVersionId: versionId,
      status: triggerOnly ? 'succeeded' : 'queued',
      input,
      maxDurationMs,
      startedAt: triggerOnly ? now : undefined,
      finishedAt: triggerOnly ? now : undefined,
    })
    .returning(runEventColumns);
  if (!run) throw new Error('Failed to create workflow run.');

  const rows = steps.map(({ nodeId, status }) => {
    const step = { runId: run.id, nodeId, iteration: 0, status };
    if (status === 'succeeded') {
      return { ...step, input, output: input, startedAt: now, finishedAt: now };
    }
    if (status === 'queued') {
      return { ...step, queuedAt: now };
    }
    return step;
  });
  const inserted = await tx.insert(stepRuns).values(rows).returning(stepEventColumns);
  recordRunUpdate(tx, run);
  recordStepUpdates(tx, inserted);
  const readySteps = steps
    .filter(({ status }) => status === 'queued')
    .map(({ nodeId }) => ({ runId: run.id, nodeId, iteration: 0, attempt: 1 }));
  return { runId: run.id, readySteps };
}
