import { randomUUID } from 'node:crypto';
import { client, db, stepRuns, workflowRuns } from '@traceai/db';
import { sql } from 'drizzle-orm';
import { afterAll, expect, it, vi } from 'vitest';
import { reconcileOnce } from './reconciler';

afterAll(() => client.end());

it('recovers due work, fences expired leases, and cancels runs past their deadline', async () => {
  // A sweep must never touch unrelated rows in the database used to run this test.
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`CREATE TEMP TABLE workflow_runs (LIKE public.workflow_runs INCLUDING ALL) ON COMMIT DROP`,
    );
    await tx.execute(
      sql`CREATE TEMP TABLE step_runs (LIKE public.step_runs INCLUDING ALL) ON COMMIT DROP`,
    );
    const active = randomUUID();
    const overdue = randomUUID();
    const cancelled = randomUUID();
    const workflowId = randomUUID();
    const old = new Date(Date.now() - 120_000);
    const future = new Date(Date.now() + 600_000);
    await tx.insert(workflowRuns).values([
      { id: active, workflowId, status: 'running', createdAt: old },
      { id: overdue, workflowId, status: 'running', maxDurationMs: 60_000, createdAt: old },
      { id: cancelled, workflowId, status: 'cancelled', finishedAt: old },
    ]);
    await tx.insert(stepRuns).values([
      { runId: active, nodeId: 'lost', status: 'queued', createdAt: old },
      {
        runId: active,
        nodeId: 'recently-queued',
        status: 'queued',
        createdAt: old,
        queuedAt: new Date(),
      },
      {
        runId: active,
        nodeId: 'expired',
        status: 'running',
        leaseId: randomUUID(),
        leaseExpiresAt: old,
      },
      {
        runId: active,
        nodeId: 'live',
        status: 'running',
        leaseId: randomUUID(),
        leaseExpiresAt: future,
      },
      {
        runId: active,
        nodeId: 'expired-retry',
        status: 'running',
        attempt: 2,
        leaseId: randomUUID(),
        leaseExpiresAt: old,
      },
      { runId: active, nodeId: 'lost-retry', status: 'retrying', attempt: 2, retryAt: old },
      { runId: active, nodeId: 'due-delay', status: 'waiting', resumeAt: old },
      { runId: active, nodeId: 'early-delay', status: 'waiting', resumeAt: future },
      {
        runId: overdue,
        nodeId: 'overdue-active',
        status: 'running',
        leaseId: randomUUID(),
        leaseExpiresAt: future,
      },
      { runId: overdue, nodeId: 'overdue-queued', status: 'queued', queuedAt: old },
      { runId: overdue, nodeId: 'finished', status: 'succeeded' },
      {
        runId: cancelled,
        nodeId: 'cancelled-expired',
        status: 'running',
        leaseId: randomUUID(),
        leaseExpiresAt: old,
      },
      {
        runId: cancelled,
        nodeId: 'cancelled-live',
        status: 'running',
        leaseId: randomUUID(),
        leaseExpiresAt: future,
      },
    ]);

    const recoverJob = vi.fn();
    await reconcileOnce({ recoverJob }, new AbortController().signal, tx);
    expect(recoverJob.mock.calls.map(([job]) => job)).toMatchObject(
      expect.arrayContaining([
        { runId: active, nodeId: 'lost', iteration: 0, attempt: 1 },
        { runId: active, nodeId: 'expired', iteration: 0, attempt: 1 },
        { runId: active, nodeId: 'expired-retry', iteration: 0, attempt: 2 },
        { runId: active, nodeId: 'lost-retry', iteration: 0, attempt: 2 },
        { runId: active, nodeId: 'due-delay', iteration: 0, attempt: 1, resume: true },
      ]),
    );
    expect(recoverJob).toHaveBeenCalledTimes(5);
    expect(await tx.select().from(workflowRuns)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: active, status: 'running' }),
        expect.objectContaining({ id: overdue, status: 'timed_out', finishedAt: expect.any(Date) }),
      ]),
    );
    expect(await tx.select().from(stepRuns)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'expired',
          status: 'queued',
          leaseId: null,
          leaseExpiresAt: null,
        }),
        expect.objectContaining({
          nodeId: 'expired-retry',
          status: 'retrying',
          retryAt: expect.any(Date),
          leaseId: null,
        }),
        expect.objectContaining({ nodeId: 'live', status: 'running', leaseExpiresAt: future }),
        expect.objectContaining({
          nodeId: 'overdue-active',
          status: 'cancelled',
          leaseId: null,
          leaseExpiresAt: null,
        }),
        expect.objectContaining({ nodeId: 'overdue-queued', status: 'cancelled' }),
        expect.objectContaining({ nodeId: 'finished', status: 'succeeded' }),
        expect.objectContaining({
          nodeId: 'cancelled-expired',
          status: 'cancelled',
          leaseId: null,
          leaseExpiresAt: null,
          finishedAt: expect.any(Date),
        }),
        expect.objectContaining({
          nodeId: 'cancelled-live',
          status: 'running',
          leaseExpiresAt: future,
        }),
      ]),
    );
  });
}, 60000);
