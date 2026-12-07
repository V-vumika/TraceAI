import { setTimeout as delay } from 'node:timers/promises';
import {
  db,
  insertRun,
  scheduleTriggers,
  withRunEvents,
  workflowVersions,
  type PublishRunEvents,
} from '@traceai/db';
import { planInitialSteps, type StepDispatcher, type StepJob } from '@traceai/engine';
import { nextCronFire, type Graph } from '@traceai/nodes';
import { and, eq, lte } from 'drizzle-orm';

type ScheduleDatabase = Pick<typeof db, 'select' | 'transaction'>;
const pollIntervalMs = 5_000;
const batchSize = 100;

export async function fireDueSchedules(
  dispatcher: Pick<StepDispatcher, 'enqueue'>,
  signal: AbortSignal,
  now = new Date(),
  database: ScheduleDatabase = db,
  publish?: PublishRunEvents,
) {
  signal.throwIfAborted();
  const due = await database
    .select({ workflowId: scheduleTriggers.workflowId })
    .from(scheduleTriggers)
    .where(lte(scheduleTriggers.nextFireAt, now))
    .orderBy(scheduleTriggers.nextFireAt, scheduleTriggers.workflowId)
    .limit(batchSize);

  const ready: StepJob[] = [];
  for (const { workflowId } of due) {
    signal.throwIfAborted();
    try {
      const jobs = await withRunEvents(database, publish, async (tx) => {
        // Recheck the due time under a row lock so a stale leader cannot fire twice.
        const [schedule] = await tx
          .select({
            cron: scheduleTriggers.cron,
            timezone: scheduleTriggers.timezone,
            scheduledAt: scheduleTriggers.nextFireAt,
            versionId: workflowVersions.id,
            graph: workflowVersions.definition,
          })
          .from(scheduleTriggers)
          .innerJoin(
            workflowVersions,
            and(
              eq(workflowVersions.id, scheduleTriggers.workflowVersionId),
              eq(workflowVersions.workflowId, scheduleTriggers.workflowId),
            ),
          )
          .where(
            and(eq(scheduleTriggers.workflowId, workflowId), lte(scheduleTriggers.nextFireAt, now)),
          )
          .for('update', { of: scheduleTriggers, skipLocked: true });
        if (!schedule) return [];
        const { cron, timezone, scheduledAt, versionId, graph } = schedule;
        const following = nextCronFire(cron, timezone, scheduledAt);
        const nextFireAt = following > now ? following : nextCronFire(cron, timezone, now);
        const steps = planInitialSteps(graph as Graph, 'schedule-trigger');
        const { readySteps } = await insertRun(tx, {
          workflowId,
          versionId,
          input: { scheduledAt: scheduledAt.toISOString(), timezone },
          steps,
        });
        await tx
          .update(scheduleTriggers)
          .set({ nextFireAt })
          .where(eq(scheduleTriggers.workflowId, workflowId));
        signal.throwIfAborted();
        return readySteps;
      });
      ready.push(...jobs);
    } catch (error) {
      signal.throwIfAborted();
      console.warn('Scheduler could not fire schedule', workflowId, error);
    }
  }

  signal.throwIfAborted();
  if (ready.length > 0) {
    // The reconciler can recover these queued steps if the Redis dispatch fails.
    await dispatcher.enqueue(ready);
  }
}

export async function runSchedules(
  dispatcher: Pick<StepDispatcher, 'enqueue'>,
  signal: AbortSignal,
  publish?: PublishRunEvents,
) {
  while (!signal.aborted) {
    const nextPass = performance.now() + pollIntervalMs;
    try {
      await fireDueSchedules(dispatcher, signal, new Date(), db, publish);
    } catch (error) {
      if (!signal.aborted) console.warn('Scheduler could not process due schedules', error);
    }
    try {
      await delay(Math.max(0, nextPass - performance.now()), undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
