import type { db } from './client';
import { stepRuns, workflowRuns } from './schema';
import type { RunTransaction } from './state-machine';

export const runEventColumns = {
  id: workflowRuns.id,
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
const pendingEvents = new WeakMap<object, RunEvent[]>();

export async function withRunEvents<T>(
  database: Pick<typeof db, 'transaction'>,
  publish: PublishRunEvents | undefined,
  operation: (tx: RunTransaction) => Promise<T>,
  config?: Parameters<typeof db.transaction>[1],
): Promise<T> {
  if (!publish) return database.transaction(operation, config);

  const events: RunEvent[] = [];
  const result = await database.transaction((tx) => {
    pendingEvents.set(tx, events);
    return operation(tx);
  }, config);

  // PostgreSQL has committed. Live notifications cannot fail the operation.
  if (events.length > 0) {
    void Promise.resolve()
      .then(() => publish(events))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.warn('Run events could not be published', message);
      });
  }
  return result;
}

export function recordRunUpdate(connection: object, row: RunRow | undefined) {
  if (!row) return;
  pendingEvents.get(connection)?.push({
    type: 'run.updated',
    runId: row.id,
    status: row.status,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  });
}

export function recordStepUpdates(connection: object, rows: readonly StepRow[]) {
  const events = pendingEvents.get(connection);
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
