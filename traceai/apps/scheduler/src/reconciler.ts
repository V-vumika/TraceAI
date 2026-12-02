import { setTimeout as delay } from 'node:timers/promises';
import { cancelRemainingSteps, db, lockRun, stepRuns, workflowRuns } from '@traceai/db';
import type { StepDispatcher, StepJob } from '@traceai/engine';
import { and, eq, gt, inArray, lte, or, sql } from 'drizzle-orm';

const batchSize = 100;
const runStatuses = ['queued', 'running', 'waiting'];
type RecoveryDatabase = Pick<typeof db, 'select' | 'transaction'>;
const clock = sql`clock_timestamp()`;
const overdueRun = and(
  inArray(workflowRuns.status, runStatuses),
  sql`(${workflowRuns.createdAt} AT TIME ZONE 'UTC') + ${workflowRuns.maxDurationMs} * interval '1 millisecond' <= ${clock}`,
);
const expiredLease = and(
  eq(stepRuns.status, 'running'),
  sql`coalesce(${stepRuns.leaseExpiresAt}, (coalesce(${stepRuns.startedAt}, ${stepRuns.createdAt}) AT TIME ZONE 'UTC') + interval '60 seconds') <= ${clock}`,
);
const recoverableStep = or(
  and(
    eq(stepRuns.status, 'queued'),
    sql`coalesce(${stepRuns.queuedAt}, ${stepRuns.createdAt} AT TIME ZONE 'UTC') <= ${clock} - interval '60 seconds'`,
  ),
  and(eq(stepRuns.status, 'retrying'), lte(stepRuns.retryAt, clock)),
  and(eq(stepRuns.status, 'waiting'), lte(stepRuns.resumeAt, clock)),
  expiredLease,
);

async function timeOutRuns(database: RecoveryDatabase, signal: AbortSignal) {
  let after: string | undefined;
  while (!signal.aborted) {
    const rows: { id: string }[] = await database
      .select({ id: workflowRuns.id })
      .from(workflowRuns)
      .where(and(overdueRun, after ? gt(workflowRuns.id, after) : undefined))
      .orderBy(workflowRuns.id)
      .limit(batchSize);
    for (const { id } of rows) {
      signal.throwIfAborted();
      await database.transaction(async (tx) => {
        // Updating the run first uses the same lock order as the worker.
        const [run] = await tx
          .update(workflowRuns)
          .set({ status: 'timed_out', finishedAt: sql`now()` })
          .where(and(eq(workflowRuns.id, id), overdueRun))
          .returning({ id: workflowRuns.id });
        signal.throwIfAborted();
        if (run) await cancelRemainingSteps(tx, run.id, true);
      });
    }
    if (rows.length < batchSize) return;
    after = rows.at(-1)?.id;
  }
}

async function prepareJob(
  database: RecoveryDatabase,
  id: string,
  runId: string,
  signal: AbortSignal,
): Promise<StepJob | undefined> {
  return database.transaction(async (tx) => {
    const run = await lockRun(tx, runId);
    signal.throwIfAborted();
    if (run?.status === 'cancelled') {
      await tx
        .update(stepRuns)
        .set({
          status: 'cancelled',
          finishedAt: clock,
          retryAt: null,
          resumeAt: null,
          leaseId: null,
          leaseExpiresAt: null,
        })
        .where(and(eq(stepRuns.id, id), expiredLease));
      return;
    }
    if (!run || !runStatuses.includes(run.status)) return;
    const [step] = await tx
      .select({
        nodeId: stepRuns.nodeId,
        iteration: stepRuns.iteration,
        attempt: stepRuns.attempt,
        status: stepRuns.status,
        resumeAt: stepRuns.resumeAt,
      })
      .from(stepRuns)
      .where(and(eq(stepRuns.id, id), recoverableStep));
    if (!step || (run.status === 'waiting' && !step.resumeAt)) return;
    signal.throwIfAborted();

    if (step.status === 'running') {
      const status = step.resumeAt ? 'waiting' : step.attempt > 1 ? 'retrying' : 'queued';
      const [reset] = await tx
        .update(stepRuns)
        .set({
          status,
          startedAt: status === 'waiting' ? undefined : null,
          leaseId: null,
          leaseExpiresAt: null,
          retryAt: status === 'retrying' ? clock : null,
        })
        .where(and(eq(stepRuns.id, id), expiredLease))
        .returning({ id: stepRuns.id });
      if (!reset) return;
    }

    const { nodeId, iteration, attempt, resumeAt } = step;
    return { runId, nodeId, iteration, attempt, ...(resumeAt && { resume: true as const }) };
  });
}

export async function reconcileOnce(
  dispatcher: Pick<StepDispatcher, 'recoverJob'>,
  signal: AbortSignal,
  database: RecoveryDatabase = db,
) {
  await timeOutRuns(database, signal);
  let after: string | undefined;
  while (!signal.aborted) {
    const rows: { id: string; runId: string }[] = await database
      .select({ id: stepRuns.id, runId: stepRuns.runId })
      .from(stepRuns)
      .innerJoin(workflowRuns, eq(stepRuns.runId, workflowRuns.id))
      .where(
        and(
          or(
            and(inArray(workflowRuns.status, runStatuses), recoverableStep),
            and(eq(workflowRuns.status, 'cancelled'), expiredLease),
          ),
          after ? gt(stepRuns.id, after) : undefined,
        ),
      )
      .orderBy(stepRuns.id)
      .limit(batchSize);
    for (const { id, runId } of rows) {
      signal.throwIfAborted();
      const job = await prepareJob(database, id, runId, signal);
      signal.throwIfAborted();
      if (job) {
        try {
          await dispatcher.recoverJob(job, signal);
        } catch (error) {
          signal.throwIfAborted();
          console.warn('Scheduler could not recover step job', job, error);
        }
      }
    }
    if (rows.length < batchSize) return;
    after = rows.at(-1)?.id;
  }
}

export async function runReconciler(
  dispatcher: Pick<StepDispatcher, 'recoverJob'>,
  signal: AbortSignal,
) {
  while (!signal.aborted) {
    const nextPass = performance.now() + 30_000;
    try {
      await reconcileOnce(dispatcher, signal);
    } catch (error) {
      if (!signal.aborted) console.warn('Scheduler reconciliation pass failed', error);
    }
    try {
      await delay(Math.max(0, nextPass - performance.now()), undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
