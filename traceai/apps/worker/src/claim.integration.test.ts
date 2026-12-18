import { randomUUID } from 'node:crypto';
import { Queue, QueueEvents } from 'bullmq';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  client,
  db,
  recordStepSpan,
  renewStepLease,
  stepRuns,
  transitionRun,
  transitionStep,
  withRunEvents,
  workflowRuns,
  workflows,
  workspaces,
  type RunEvent,
} from '@traceai/db';
import {
  createRunEventPublisher,
  runEventChannel,
  StepDispatcher,
  stepJobId,
  stepQueueName,
  stepRedisConnection,
  type StepJob,
} from '@traceai/engine';
import * as telemetry from '@traceai/telemetry/spans';
import { createWorkerMetrics } from '@traceai/telemetry/metrics';
import { createGraphRedis } from './graph-cache';
import { claimStep } from './claim';
import { createStepWorker, processStepJob } from './worker';
import { releaseWorkspaceSlot, renewWorkspaceSlot } from './workspace-semaphore';

const redis = createGraphRedis(process.env);
const dispatcher = { enqueue: vi.fn() };
const workspaceId = randomUUID();
const workflowId = randomUUID();
const runId = randomUUID();

async function seedStep(nodeId: string, status = 'queued', iteration = 0) {
  const [row] = await db
    .insert(stepRuns)
    .values({
      runId,
      nodeId,
      status,
      iteration,
      input: { ticket: 42 },
    })
    .returning();
  if (!row) throw new Error('Failed to create test step');
  return row;
}

function job(nodeId: string, iteration = 0): StepJob {
  return { runId, nodeId, iteration, attempt: 1 };
}

describe('worker claims in PostgreSQL', () => {
  beforeAll(async () => {
    await db.transaction(async (tx) => {
      await tx.insert(workspaces).values({ id: workspaceId, name: 'Claim test' });
      await tx
        .insert(workflows)
        .values({ id: workflowId, workspaceId, name: 'Claim test', definition: {} });
      await tx.insert(workflowRuns).values({ id: runId, workflowId, status: 'queued' });
    });
  }, 60000);

  afterAll(async () => {
    try {
      await db.transaction(async (tx) => {
        await tx.delete(stepRuns).where(eq(stepRuns.runId, runId));
        await tx.delete(workflowRuns).where(eq(workflowRuns.id, runId));
        await tx.delete(workflows).where(eq(workflows.id, workflowId));
        await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
      });
    } finally {
      redis.disconnect();
      await client.end();
    }
  }, 60000);

  it('returns the updated row only once for the matching run, node and iteration', async () => {
    const row = await seedStep('classify', 'queued', 1);
    expect(await claimStep({ ...job('classify', 1), runId: randomUUID() })).toBeUndefined();
    expect(await claimStep(job('classify', 0))).toBeUndefined();
    const claimed = await claimStep(job('classify', 1));
    expect(claimed).toMatchObject({
      ...row,
      status: 'running',
      startedAt: expect.any(Date),
      leaseId: expect.any(String),
      leaseExpiresAt: expect.any(Date),
    });
    expect(await claimStep(job('classify', 1))).toBeUndefined();
    expect(await db.query.stepRuns.findFirst({ where: eq(stepRuns.id, row.id) })).toEqual(claimed);
  });

  it('skips missing steps', async () => {
    expect(await claimStep(job('missing-node'))).toBeUndefined();
  });

  it('extends only the live lease and fences the previous owner of the same attempt', async () => {
    const data = job('leased');
    await seedStep(data.nodeId);
    const first = await claimStep(data);
    if (!first?.leaseId || !first.leaseExpiresAt) throw new Error('Expected a lease on claim');
    const original = { id: first.id, attempt: first.attempt, leaseId: first.leaseId };
    const [shortened] = await db
      .update(stepRuns)
      .set({ leaseExpiresAt: sql`clock_timestamp() + interval '30 seconds'` })
      .where(eq(stepRuns.id, first.id))
      .returning();
    expect(await renewStepLease(db, original)).toBe(true);
    const extended = await db.query.stepRuns.findFirst({ where: eq(stepRuns.id, first.id) });
    expect(extended?.leaseId).toBe(first.leaseId);
    expect(extended?.leaseExpiresAt?.getTime()).toBeGreaterThan(
      (shortened?.leaseExpiresAt?.getTime() ?? 0) + 20_000,
    );

    await db
      .update(stepRuns)
      .set({ leaseExpiresAt: new Date(0) })
      .where(eq(stepRuns.id, first.id));
    expect(await renewStepLease(db, original)).toBe(false);
    expect(await transitionStep(db, first, 'running', 'succeeded')).toBeUndefined();

    // Simulate a future reconciler handing the same attempt back to the queue.
    await db
      .update(stepRuns)
      .set({ status: 'queued', leaseId: null, leaseExpiresAt: null })
      .where(eq(stepRuns.id, first.id));
    const second = await claimStep(data);
    if (!second?.leaseId) throw new Error('Expected a new lease after re-claim');
    expect(second.leaseId).not.toBe(first.leaseId);
    await recordStepSpan(
      db,
      { id: second.id, attempt: second.attempt, leaseId: second.leaseId },
      '1234567890abcdef',
    );
    await recordStepSpan(db, original, 'fedcba0987654321');
    expect(await renewStepLease(db, original)).toBe(false);
    expect(await transitionStep(db, first, 'running', 'succeeded')).toBeUndefined();
    expect(await transitionStep(db, data, 'running', 'succeeded')).toBeUndefined();
    expect(await transitionStep(db, second, 'running', 'succeeded')).toMatchObject({
      status: 'succeeded',
      spanId: '1234567890abcdef',
      leaseId: null,
      leaseExpiresAt: null,
    });
    expect(
      await renewStepLease(db, { id: second.id, attempt: second.attempt, leaseId: second.leaseId }),
    ).toBe(false);
  }, 30000);

  it('saves the recording span ID before processing and leaves untraced steps empty', async () => {
    const traced = await seedStep('recorded-span');
    const untraced = await seedStep('no-recorded-span');
    const spanId = '0123456789abcdef';
    const span = {
      isRecording: () => true,
      spanContext: () => ({ traceId: runId.replaceAll('-', ''), spanId, traceFlags: 1 }),
    } as telemetry.Span;
    const handler = vi.fn(async (step: typeof traced) => {
      const stored = await db.query.stepRuns.findFirst({ where: eq(stepRuns.id, step.id) });
      expect(stored?.spanId).toBe(step.id === traced.id ? spanId : null);
    });

    const withSpan = vi
      .spyOn(telemetry, 'withWorkflowStepSpan')
      .mockImplementationOnce((_job, execute) => execute(span));
    try {
      await processStepJob(job(traced.nodeId), redis, handler, dispatcher);
      await processStepJob(job(untraced.nodeId), redis, handler, dispatcher);
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      withSpan.mockRestore();
    }
  }, 30000);

  it('claims only the matching retry attempt after its deadline', async () => {
    const step = await seedStep('scheduled-retry', 'retrying');
    const retry = { ...job(step.nodeId), attempt: 2 };
    await db
      .update(stepRuns)
      .set({ attempt: 2, retryAt: new Date(Date.now() + 60_000) })
      .where(eq(stepRuns.id, step.id));
    expect(await claimStep(job(step.nodeId))).toBeUndefined();
    expect(await claimStep(retry)).toBeUndefined();

    await db
      .update(stepRuns)
      .set({ retryAt: new Date(0) })
      .where(eq(stepRuns.id, step.id));
    expect(await claimStep({ ...retry, attempt: 3 })).toBeUndefined();
    expect(await claimStep(retry)).toMatchObject({ attempt: 2, status: 'running', retryAt: null });
    expect(await claimStep(retry)).toBeUndefined();
  }, 30000);

  it.each([
    'pending',
    'running',
    'retrying',
    'waiting',
    'succeeded',
    'failed',
    'skipped',
    'cancelled',
  ])('preserves a step already in %s', async (status) => {
    const row = await seedStep('existing-' + status, status);
    expect(await claimStep(job(row.nodeId))).toBeUndefined();
    expect(await db.query.stepRuns.findFirst({ where: eq(stepRuns.id, row.id) })).toEqual(row);
  });

  it('propagates a PostgreSQL error without entering the handler', async () => {
    const handler = vi.fn();
    // PostgreSQL rejects malformed UUID parameters before it can update a row.
    await expect(
      processStepJob({ ...job('bad-id'), runId: 'invalid-uuid' }, redis, handler, dispatcher),
    ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '22P02' }) });
    expect(handler).not.toHaveBeenCalled();
  });

  it('defers the same attempt when Redis loses the workspace permit reply', async () => {
    const row = await seedStep('lost-permit-reply');
    const data = job(row.nodeId);
    const handler = vi.fn();
    const evalSpy = vi
      .spyOn(redis, 'eval')
      .mockImplementationOnce(async (_, _count, key, token) => {
        await redis.zadd(String(key), Date.now() + 60_000, String(token));
        throw new Error('Command timed out');
      });
    try {
      const defer = await processStepJob(data, redis, handler, dispatcher);
      expect(defer).toBe('deferred');
      expect(handler).not.toHaveBeenCalled();
      expect(await db.query.stepRuns.findFirst({ where: eq(stepRuns.id, row.id) })).toEqual(row);
      expect(await redis.zcard('sem:ws:' + workspaceId)).toBe(0);

      await processStepJob(data, redis, handler, dispatcher);
      expect(handler).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: row.id, attempt: 1, status: 'running' }),
        data,
        undefined,
        expect.any(AbortSignal),
      );
    } finally {
      evalSpy.mockRestore();
    }
  }, 30000);

  it('lets exactly one concurrent claimant enter processing', async () => {
    const row = await seedStep('contended');
    const handler = vi.fn();
    await Promise.all(
      Array.from({ length: 8 }, () => processStepJob(job(row.nodeId), redis, handler, dispatcher)),
    );
    expect(handler).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: row.id, status: 'running' }),
      job(row.nodeId),
      undefined,
      expect.any(AbortSignal),
    );
  });

  it('publishes only committed worker status changes on the run channel', async () => {
    const [run] = await db
      .insert(workflowRuns)
      .values({ workflowId, status: 'queued' })
      .returning();
    if (!run) throw new Error('Failed to create test run');
    const data = { ...job('publish-event'), runId: run.id };
    const events: RunEvent[] = [];
    const subscriber = redis.duplicate({ lazyConnect: true });
    const publisher = createRunEventPublisher(process.env);
    try {
      const [step] = await db
        .insert(stepRuns)
        .values({ ...data, status: 'queued' })
        .returning();
      if (!step) throw new Error('Failed to create test step');
      await subscriber.connect();
      subscriber.on('message', (_, message) => events.push(JSON.parse(message) as RunEvent));
      await subscriber.subscribe(runEventChannel(run.id));

      await expect(
        withRunEvents(db, publisher.publish, async (tx) => {
          await transitionRun(tx, run.id, 'queued', 'cancelled');
          throw new Error('Abort test transaction');
        }),
      ).rejects.toThrow('Abort test transaction');

      const metrics = createWorkerMetrics();
      await processStepJob(
        data,
        redis,
        async () => {
          await vi.waitFor(() => expect(events).toHaveLength(2));
          expect(
            await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, run.id) }),
          ).toMatchObject({ status: 'running' });
          return { status: 'success', output: 'private result', logs: [], durationMs: 5, nodeType: 'javascript' };
        },
        dispatcher,
        1,
        publisher.publish,
        metrics,
      );
      const sample = await metrics.registry.metrics();
      expect(sample).toContain('engine_steps_total{status="success",node_type="javascript"} 1');
      expect(sample).toContain('engine_step_duration_seconds_sum{status="success",node_type="javascript"} 0.005');

      const stepEvent = {
        type: 'step.updated',
        runId: run.id,
        stepId: step.id,
        nodeId: data.nodeId,
        iteration: 0,
        attempt: 1,
      };
      const runEvent = { type: 'run.updated', runId: run.id };
      await vi.waitFor(() =>
        expect(events).toEqual([
          { ...stepEvent, status: 'running', durationMs: null },
          { ...runEvent, status: 'running', finishedAt: null },
          { ...stepEvent, status: 'succeeded', durationMs: expect.any(Number) },
          { ...runEvent, status: 'succeeded', finishedAt: expect.any(String) },
        ]),
      );
    } finally {
      subscriber.disconnect();
      publisher.close();
      await db.transaction(async (tx) => {
        await tx.delete(stepRuns).where(eq(stepRuns.runId, run.id));
        await tx.delete(workflowRuns).where(eq(workflowRuns.id, run.id));
      });
    }
  }, 30000);

  it('consumes a task 51 job and acknowledges a duplicate delivery', async () => {
    const row = await seedStep('from-queue');
    const data = job(row.nodeId);
    const options = {
      prefix: 'claim-test-' + randomUUID(),
      connection: {
        ...stepRedisConnection(process.env),
        maxRetriesPerRequest: null,
        connectTimeout: 3000,
        retryStrategy: () => null,
      },
    };
    const queue = new Queue<StepJob>(stepQueueName, options);
    const events = new QueueEvents(stepQueueName, options);
    const handler = vi.fn();
    const dispatcher = new StepDispatcher(options);
    const worker = createStepWorker(options, redis, handler, dispatcher);
    try {
      await events.waitUntilReady();
      await dispatcher.enqueue([data]);
      const original = await queue.getJob(stepJobId(data));
      if (!original) throw new Error('Expected a dispatched step job');
      await original.waitUntilFinished(events, 20000);
      // Use a different delivery ID to exercise the DB guard past Redis deduplication.
      const duplicate = await queue.add('step', data, { jobId: 'duplicate-delivery' });
      await duplicate.waitUntilFinished(events, 20000);
      expect(handler).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: row.id, status: 'running' }),
        data,
        undefined,
        expect.any(AbortSignal),
      );
      expect(await queue.getCompletedCount()).toBe(2);
    } finally {
      await worker.close();
      await events.close();
      await dispatcher.close();
      await queue.obliterate({ force: true });
      await queue.close();
    }
  }, 60000);

  it('starts a run on its first claim and preserves the start time on later claims', async () => {
    const [run] = await db
      .insert(workflowRuns)
      .values({ workflowId, status: 'queued' })
      .returning();
    if (!run) throw new Error('Failed to create test run');

    try {
      const nodeIds = ['first', 'second'];
      await db
        .insert(stepRuns)
        .values(nodeIds.map((nodeId) => ({ runId: run.id, nodeId, status: 'queued' })));

      const handler = vi.fn();
      await processStepJob({ ...job('first'), runId: run.id }, redis, handler, dispatcher);
      const started = await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, run.id) });
      expect(started).toMatchObject({ status: 'running', startedAt: expect.any(Date) });
      await processStepJob({ ...job('second'), runId: run.id }, redis, handler, dispatcher);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, run.id) })).toEqual(
        started,
      );
    } finally {
      await db.transaction(async (tx) => {
        await tx.delete(stepRuns).where(eq(stepRuns.runId, run.id));
        await tx.delete(workflowRuns).where(eq(workflowRuns.id, run.id));
      });
    }
  });

  it('shares workspace capacity across workers and defers the same attempt until space opens', async () => {
    const otherWorkspace = randomUUID();
    const sameWorkspaceWorkflow = randomUUID();
    const otherWorkspaceWorkflow = randomUUID();
    const [first, deferred, independent] = ['first', 'deferred', 'independent'].map((nodeId) => ({
      ...job(nodeId),
      runId: randomUUID(),
    })) as [StepJob, StepJob, StepJob];
    const jobs = [first, deferred, independent];
    const testRuns = jobs.map(({ runId }) => runId);
    const otherWorkflows = [sameWorkspaceWorkflow, otherWorkspaceWorkflow];
    await db.transaction(async (tx) => {
      await tx.insert(workspaces).values({ id: otherWorkspace, name: 'Independent workspace' });
      await tx.insert(workflows).values([
        { id: sameWorkspaceWorkflow, workspaceId, name: 'Second workflow', definition: {} },
        {
          id: otherWorkspaceWorkflow,
          workspaceId: otherWorkspace,
          name: 'Independent workflow',
          definition: {},
        },
      ]);
      await tx.insert(workflowRuns).values([
        { id: first.runId, workflowId, status: 'queued' },
        { id: deferred.runId, workflowId: sameWorkspaceWorkflow, status: 'queued' },
        { id: independent.runId, workflowId: otherWorkspaceWorkflow, status: 'queued' },
      ]);
      await tx
        .insert(stepRuns)
        .values(jobs.map(({ runId, nodeId }) => ({ runId, nodeId, status: 'queued' })));
    });
    const options = {
      prefix: 'workspace-test-' + randomUUID(),
      connection: {
        ...stepRedisConnection(process.env),
        maxRetriesPerRequest: null,
        connectTimeout: 3000,
        retryStrategy: () => null,
      },
    };
    const queue = new Queue<StepJob>(stepQueueName, options);
    const dispatcher = new StepDispatcher(options);
    let finishFirst = () => {};
    const holdFirst = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const handler = vi.fn(async (_step, data: StepJob) => {
      if (data.runId === first.runId) await holdFirst;
      return { status: 'success' as const, output: {}, logs: [], durationMs: 0 };
    });
    const workers = [1, 2].map(() => createStepWorker(options, redis, handler, dispatcher, 1));
    const key = 'sem:ws:' + workspaceId;
    const expired = { key, token: randomUUID() };
    try {
      await Promise.all(workers.map((worker) => worker.waitUntilReady()));
      // This token represents a crashed worker whose lease has already expired.
      await redis.zadd(key, 1, expired.token);
      await dispatcher.enqueue([first]);
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1), { timeout: 10000 });
      expect(await redis.zcard(key)).toBe(1);
      expect(await redis.zscore(key, expired.token)).toBeNull();
      expect(await renewWorkspaceSlot(redis, expired)).toBe(false);
      await releaseWorkspaceSlot(redis, expired);
      expect(await redis.zcard(key)).toBe(1);
      const [token] = await redis.zrange(key, 0, -1);
      if (!token) throw new Error('Expected an active workspace permit');
      const shortenedExpiry = Date.now() + 30_000;
      await redis.zadd(key, shortenedExpiry, token);
      expect(await renewWorkspaceSlot(redis, { key, token })).toBe(true);
      expect(Number(await redis.zscore(key, token))).toBeGreaterThan(shortenedExpiry);
      await dispatcher.enqueue([deferred, independent]);

      await vi.waitFor(
        async () => {
          const blocked = await queue.getJob(stepJobId(deferred));
          expect(await blocked?.getState()).toBe('delayed');
          expect(blocked?.attemptsMade).toBe(0);
          const other = await queue.getJob(stepJobId(independent));
          expect(await other?.getState()).toBe('completed');
        },
        { timeout: 10000 },
      );
      expect(handler.mock.calls.map(([, data]) => data.runId)).toEqual([
        first.runId,
        independent.runId,
      ]);
      expect(
        await db.query.stepRuns.findFirst({ where: eq(stepRuns.runId, deferred.runId) }),
      ).toMatchObject({ status: 'queued', attempt: 1, startedAt: null, leaseId: null });

      finishFirst();
      await vi.waitFor(
        async () => {
          const completed = await queue.getJob(stepJobId(deferred));
          expect(await completed?.getState()).toBe('completed');
          expect(completed?.attemptsMade).toBe(1);
        },
        { timeout: 10000 },
      );
      expect(handler.mock.calls.map(([, data]) => data)).toEqual([first, independent, deferred]);
      expect(await redis.zcard(key)).toBe(0);
    } finally {
      finishFirst();
      await Promise.all(workers.map((worker) => worker.close()));
      await dispatcher.close();
      await queue.obliterate({ force: true });
      await queue.close();
      await redis.del(key, 'sem:ws:' + otherWorkspace);
      await db.transaction(async (tx) => {
        await tx.delete(stepRuns).where(inArray(stepRuns.runId, testRuns));
        await tx.delete(workflowRuns).where(inArray(workflowRuns.id, testRuns));
        await tx.delete(workflows).where(inArray(workflows.id, otherWorkflows));
        await tx.delete(workspaces).where(eq(workspaces.id, otherWorkspace));
      });
    }
  }, 60000);

  it('persists one completion and leaves terminal steps unchanged', async () => {
    const step = await seedStep('completion-race', 'running', 1);
    const otherIteration = await seedStep(step.nodeId, 'running');
    const results = await Promise.all([
      transitionStep(db, step, 'running', 'succeeded', { output: { value: 42 } }),
      transitionStep(db, step, 'running', 'failed', { error: { message: 'failed' } }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results.find(Boolean);
    expect(winner).toEqual(
      expect.objectContaining({
        id: step.id,
        finishedAt: expect.any(Date),
        input: step.input,
        ...(results[0]
          ? { status: 'succeeded', output: { value: 42 }, error: null }
          : { status: 'failed', output: null, error: { message: 'failed' } }),
      }),
    );
    await expect(transitionStep(db, step, 'succeeded', 'running')).rejects.toThrow(
      'Invalid state transition',
    );
    expect(await db.query.stepRuns.findFirst({ where: eq(stepRuns.id, step.id) })).toEqual(winner);
    expect(
      await db.query.stepRuns.findFirst({ where: eq(stepRuns.id, otherIteration.id) }),
    ).toEqual(otherIteration);
  });

  it('rejects a stale run update and preserves the committed output', async () => {
    const [run] = await db
      .insert(workflowRuns)
      .values({ workflowId, status: 'running' })
      .returning();
    if (!run) throw new Error('Failed to create test run');

    try {
      const completed = await transitionRun(db, run.id, 'running', 'succeeded', { output: 42 });
      expect(completed).toMatchObject({
        status: 'succeeded',
        output: 42,
        finishedAt: expect.any(Date),
      });
      await expect(
        transitionRun(db, run.id, 'running', 'failed', { output: 0 }),
      ).resolves.toBeUndefined();
      await expect(transitionRun(db, run.id, 'succeeded', 'running')).rejects.toThrow(
        'Invalid state transition',
      );
      expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, run.id) })).toEqual(
        completed,
      );
    } finally {
      await db.delete(workflowRuns).where(eq(workflowRuns.id, run.id));
    }
  });
});
