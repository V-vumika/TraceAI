import { randomUUID } from 'node:crypto';
import {
  client,
  db,
  scheduleTriggers,
  stepRuns,
  workflowRuns,
  workflowVersions,
} from '@traceai/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, expect, it, vi } from 'vitest';
import { fireDueSchedules } from './schedules';

afterAll(() => client.end());

it.each([
  {
    scenario: 'a backlog across the spring clock change',
    cron: '0 9 * * *',
    occurrence: '2026-03-07T14:00:00Z',
    now: '2026-03-09T14:00:00Z',
    next: '2026-03-10T13:00:00Z',
  },
  {
    scenario: 'a late poll in the repeated fall hour',
    cron: '30 1 * * *',
    occurrence: '2026-11-01T05:30:00Z',
    now: '2026-11-01T06:15:00Z',
    next: '2026-11-02T06:30:00Z',
  },
])(
  'records one run and advances the schedule for $scenario',
  async ({ cron, occurrence, now, next }) => {
    await db.transaction(async (tx) => {
      // A sweep in this suite only sees test rows.
      await tx.execute(
        sql`create temp table schedule_triggers (like public.schedule_triggers including all) on commit drop`,
      );
      await tx.execute(
        sql`create temp table workflow_versions (like public.workflow_versions including all) on commit drop`,
      );
      await tx.execute(
        sql`create temp table workflow_runs (like public.workflow_runs including all) on commit drop`,
      );
      await tx.execute(
        sql`create temp table step_runs (like public.step_runs including all) on commit drop`,
      );

      const workflowId = randomUUID();
      const versionId = randomUUID();
      const timezone = 'America/New_York';
      const scheduledAt = new Date(occurrence);
      const pollTime = new Date(now);
      await tx.insert(workflowVersions).values({
        id: versionId,
        workflowId,
        version: 1,
        definition: {
          nodes: [
            { id: 'schedule', data: { nodeType: 'schedule-trigger', config: { cron, timezone } } },
            { id: 'next', data: { nodeType: 'javascript', config: { code: 'return input;' } } },
          ],
          edges: [{ id: 'next-edge', source: 'schedule', target: 'next' }],
        },
      });
      await tx.insert(scheduleTriggers).values({
        workflowId,
        workflowVersionId: versionId,
        cron,
        timezone,
        nextFireAt: scheduledAt,
      });

      const dispatcher = { enqueue: vi.fn().mockRejectedValueOnce(new Error('Redis unavailable')) };
      const signal = new AbortController().signal;
      await fireDueSchedules(dispatcher, signal, new Date(scheduledAt.getTime() - 1), tx);
      expect(dispatcher.enqueue).not.toHaveBeenCalled();
      await expect(fireDueSchedules(dispatcher, signal, pollTime, tx)).rejects.toThrow(
        'Redis unavailable',
      );
      const [run] = await tx
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.workflowId, workflowId));
      const input = { scheduledAt: scheduledAt.toISOString(), timezone };
      expect(run).toMatchObject({ workflowVersionId: versionId, status: 'queued', input });
      const steps = await tx.select().from(stepRuns).where(eq(stepRuns.runId, run!.id));
      expect(steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            nodeId: 'schedule',
            status: 'succeeded',
            input,
            output: input,
          }),
          expect.objectContaining({ nodeId: 'next', status: 'queued', attempt: 1 }),
        ]),
      );
      expect(dispatcher.enqueue).toHaveBeenCalledExactlyOnceWith([
        { runId: run!.id, nodeId: 'next', iteration: 0, attempt: 1 },
      ]);
      await fireDueSchedules(dispatcher, signal, pollTime, tx);
      expect(dispatcher.enqueue).toHaveBeenCalledTimes(1);
      expect(await tx.select().from(scheduleTriggers)).toMatchObject([
        { nextFireAt: new Date(next) },
      ]);
      expect(await tx.select().from(workflowRuns)).toHaveLength(1);
    });
  },
);
