import { recordFinishedWorkflowRun } from '@traceai/telemetry/spans';
import type { db } from './client';
import { stepRuns, workflowRuns } from './schema';
import type { RunTransaction } from './state-machine';

export const runEventColumns = {
  id: workflowRuns.id,
  workflowId: workflowRuns.workflowId,
  workflowVersionId: workflowRuns.workflowVersionId,
  createdAt: workflowRuns.createdAt,
  status: workflowRuns.status,
  finishedAt: workflowRuns.finishedAt,
};

export const stepEventColumns = {
  id: stepRuns.id,
  runId: stepRuns.runId,
  nodeId: stepRuns.nodeId,
  iteration: stepRuns.iteration,
  status: stepRuns.status,
  attempt: stepRuns.attempt,
  startedAt: stepRuns.startedAt,
  finishedAt: stepRuns.finishedAt,
};

type RunRow = Pick<typeof workflowRuns.$inferSelect, keyof typeof runEventColumns>;
type StepRow = Pick<typeof stepRuns.$inferSelect, keyof typeof stepEventColumns>;

export type RunEvent =
  | { type: 'run.updated'; runId: string; status: string; finishedAt: string | null }
  | {
      type: 'step.updated';
      runId: string;
      stepId: string;
      nodeId: string;
      iteration: number;
      status: string;
      attempt: number;
      durationMs: number | null;
    };

export type PublishRunEvents = (events: readonly RunEvent[]) => Promise<void>;
type FinishedRun = RunRow & { finishedAt: Date };
const pendingEvents = new WeakMap<object, { live: RunEvent[] | undefined; finished: FinishedRun[] }>();

export async function withRunEvents<T>(
  database: Pick<typeof db, 'transaction'>,
  publish: PublishRunEvents | undefined,
  operation: (tx: RunTransaction) => Promise<T>,
  config?: Parameters<typeof db.transaction>[1],
): Promise<T> {
  const live: RunEvent[] | undefined = publish ? [] : undefined;
  const finished: FinishedRun[] = [];
  const result = await database.transaction((tx) => {
    pendingEvents.set(tx, { live, finished });
    return operation(tx);
  }, config);

  // PostgreSQL has committed. Live notifications cannot fail the operation.
  for (const run of finished) recordFinishedWorkflowRun(run);
  if (publish && live?.length) {
    void Promise.resolve()
      .then(() => publish(live))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.warn('Run events could not be published', message);
      });
  }
  return result;
}

export function recordRunUpdate(connection: object, row: RunRow | undefined) {
  if (!row) return;
  const events = pendingEvents.get(connection);
  if (!events) return;
  if (row.finishedAt) events.finished.push({ ...row, finishedAt: row.finishedAt });
  events.live?.push({
    type: 'run.updated',
    runId: row.id,
    status: row.status,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  });
}

export function recordStepUpdates(connection: object, rows: readonly StepRow[]) {
  const events = pendingEvents.get(connection)?.live;
  if (!events) return;
  for (const { id, runId, nodeId, iteration, status, attempt, startedAt, finishedAt } of rows) {
    events.push({
      type: 'step.updated',
      runId,
      stepId: id,
      nodeId,
      iteration,
      status,
      attempt,
      durationMs:
        startedAt && finishedAt ? Math.max(0, finishedAt.getTime() - startedAt.getTime()) : null,
    });
  }
}
