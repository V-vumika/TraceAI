import { setTimeout as delay } from 'node:timers/promises';
import {
  db,
  lockRun,
  overdueRun,
  recordStepUpdates,
  stepEventColumns,
  stepRuns,
  timeOutRun,
  withRunEvents,
  workflowRuns,
  type PublishRunEvents,
} from '@traceai/db';
import type { StepDispatcher, StepJob } from '@traceai/engine';
import type { createSchedulerMetrics } from '@traceai/telemetry/metrics';
import { and, eq, gt, inArray, lte, or, sql } from 'drizzle-orm';

const batchSize = 100;
const runStatuses = ['queued', 'running', 'waiting'];
type RecoveryDatabase = Pick<typeof db, 'select' | 'transaction'>;
type RepairMetrics = ReturnType<typeof createSchedulerMetrics>['repairs'];
type RepairKind = 'lease_expired' | 'timed_out';
const clock = sql`clock_timestamp()`;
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

async function timeOutRuns(
  database: RecoveryDatabase,
  signal: AbortSignal,
  publish?: PublishRunEvents,
  repairs?: RepairMetrics,
) {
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
      const timedOut = await withRunEvents(database, publish, async (tx) => {
        const changed = await timeOutRun(tx, id);
        signal.throwIfAborted();
        return changed;
      });
      if (timedOut) repairs?.inc({ kind: 'timed_out' });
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
  publish?: PublishRunEvents,
): Promise<{ job?: StepJob; repair?: RepairKind } | undefined> {
  return withRunEvents(database, publish, async (tx) => {
    const run = await lockRun(tx, runId);
    signal.throwIfAborted();
    if (run?.status === 'cancelled') {
      const cancelled = await tx
        .update(stepRuns)
        .set({
          status: 'cancelled',
          finishedAt: clock,
          retryAt: null,
          resumeAt: null,
          leaseId: null,
          leaseExpiresAt: null,
        })
        .where(and(eq(stepRuns.id, id), expiredLease))
        .returning(stepEventColumns);
      recordStepUpdates(tx, cancelled);
      return cancelled.length ? { repair: 'lease_expired' } : undefined;
    }
    if (!run || !runStatuses.includes(run.status)) return;
    if (run.maxDurationMs !== null && (await timeOutRun(tx, runId))) {
      signal.throwIfAborted();
      return { repair: 'timed_out' };
    }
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
        .returning(stepEventColumns);
      if (!reset) return;
      recordStepUpdates(tx, [reset]);
    }

    const { nodeId, iteration, attempt, resumeAt } = step;
    return {
      job: { runId, nodeId, iteration, attempt, ...(resumeAt && { resume: true as const }) },
      ...(step.status === 'running' && { repair: 'lease_expired' as const }),
    };
  });
}

export async function reconcileOnce(
  dispatcher: Pick<StepDispatcher, 'recoverJob'>,
  signal: AbortSignal,
  database: RecoveryDatabase = db,
  publish?: PublishRunEvents,
  repairs?: RepairMetrics,
) {
  await timeOutRuns(database, signal, publish, repairs);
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
      const prepared = await prepareJob(database, id, runId, signal, publish);
      if (prepared?.repair) repairs?.inc({ kind: prepared.repair });
      const job = prepared?.job;
      signal.throwIfAborted();
      if (job) {
        try {
          if (await dispatcher.recoverJob(job, signal, prepared.repair === 'lease_expired')) {
            repairs?.inc({ kind: 're_enqueued' });
          }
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
  publish?: PublishRunEvents,
  repairs?: RepairMetrics,
) {
  while (!signal.aborted) {
    const nextPass = performance.now() + 30_000;
    try {
      await reconcileOnce(dispatcher, signal, db, publish, repairs);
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
