import { randomUUID } from 'node:crypto';
import { request } from 'node:https';
import { client, datasetItems, datasets, db, evalResults, evalRuns, stepRuns, workflowRuns, workflowVersions, workflows, workspaces } from '@traceai/db';
import type { StepJob } from '@traceai/engine';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { readRun } from '../../api/src/runs';
import { reconcileEvaluation } from '../../scheduler/src/evals';
import { executeClaimedStep } from './execute-step';
import { createGraphRedis } from './graph-cache';
import { processStepJob } from './worker';

vi.mock('node:https', { spy: true });

const workspaceId = randomUUID();
const workflowId = randomUUID();
const versionId = randomUUID();
const redis = createGraphRedis(process.env);
const signal = new AbortController().signal;
const definition = {
  nodes: [
    { id: 'start', data: { nodeType: 'manual-trigger' } },
    { id: 'send', data: { nodeType: 'http', config: { method: 'POST', url: 'https://hooks.example.test/events' } } },
  ],
  edges: [{ id: 'start-send', source: 'start', target: 'send' }],
};

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(workspaces).values({ id: workspaceId, name: 'Evaluation execution tests' });
    await tx.insert(workflows).values({ id: workflowId, workspaceId, name: 'Evaluation workflow', definition });
    await tx.insert(workflowVersions).values({ id: versionId, workflowId, version: 1, definition });
  });
}, 60_000);

beforeEach(() => {
  vi.mocked(request).mockClear().mockImplementation(() => { throw new Error('The evaluation made a real HTTP request.'); });
});

afterAll(async () => {
  const runs = db.select({ id: workflowRuns.id }).from(workflowRuns).where(eq(workflowRuns.workflowId, workflowId));
  try {
    await db.transaction(async (tx) => {
      await tx.delete(datasets).where(eq(datasets.workspaceId, workspaceId));
      await tx.delete(stepRuns).where(inArray(stepRuns.runId, runs));
      await tx.delete(workflowRuns).where(eq(workflowRuns.workflowId, workflowId));
      await tx.delete(workflowVersions).where(eq(workflowVersions.id, versionId));
      await tx.delete(workflows).where(eq(workflows.id, workflowId));
      await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
    });
  } finally {
    redis.disconnect();
    await client.end();
  }
}, 60_000);

async function seedEvaluation(concurrency: number, examples: number, nodeId: string | null = null) {
  const datasetId = randomUUID();
  const id = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(datasets).values({ id: datasetId, workspaceId, name: 'Evaluation cases' });
    const items = await tx.insert(datasetItems).values(Array.from({ length: examples }, (_, index) => ({
      datasetId, input: { index },
    }))).returning({ id: datasetItems.id, input: datasetItems.input });
    await tx.insert(evalRuns).values({ id, workspaceId, datasetId, workflowId, versionId,
      targetType: nodeId ? 'node' : 'workflow_version', nodeId, concurrency });
    await tx.insert(evalResults).values(items.map((item) => ({ evalRunId: id, datasetId, datasetItemId: item.id, input: item.input })));
  });
  return id;
}

function jobQueue() {
  const pending: StepJob[] = [];
  return { pending, enqueue: vi.fn(async (jobs: StepJob[]) => { pending.push(...jobs); }) };
}

it('holds the cap across scheduler passes and records the safe outputs for every snapshot', async () => {
  const id = await seedEvaluation(2, 3);
  const jobs = jobQueue();
  const readRuns = () => db.select().from(workflowRuns).where(eq(workflowRuns.evalRunId, id));
  await Promise.all([reconcileEvaluation(id, jobs, signal), reconcileEvaluation(id, jobs, signal)]);
  await reconcileEvaluation(id, jobs, signal);
  expect(await readRuns()).toHaveLength(2);
  expect(jobs.pending).toHaveLength(2);

  const first = jobs.pending.shift();
  if (!first) throw new Error('Expected an evaluation job.');
  await processStepJob(first, redis, executeClaimedStep, jobs);
  expect(await readRun(first.runId, { workspaceId })).toMatchObject({ run: { mode: 'eval', status: 'succeeded' } });
  await reconcileEvaluation(id, jobs, signal);
  expect(await readRuns()).toHaveLength(3);
  expect(jobs.pending).toHaveLength(2);
  for (const job of jobs.pending) await processStepJob(job, redis, executeClaimedStep, jobs);
  await reconcileEvaluation(id, jobs, signal);
  await reconcileEvaluation(id, jobs, signal);

  const results = await db.select().from(evalResults).where(eq(evalResults.evalRunId, id));
  expect(results).toHaveLength(3);
  expect(new Set(results.map(({ runId }) => runId)).size).toBe(3);
  for (const result of results) {
    expect(result).toMatchObject({ status: 'succeeded', output: { status: 200, headers: {}, body: null } });
  }
  expect(await db.query.evalRuns.findFirst({ where: eq(evalRuns.id, id) })).toMatchObject({ status: 'succeeded' });
  expect(request).not.toHaveBeenCalled();
}, 60_000);

it('keeps a queued node run after dispatch fails and processes later items after a failure', async () => {
  const id = await seedEvaluation(1, 2, 'send');
  const jobs = jobQueue();
  jobs.enqueue.mockRejectedValueOnce(new Error('Queue unavailable'));
  await expect(reconcileEvaluation(id, jobs, signal)).rejects.toThrow('Queue unavailable');
  await reconcileEvaluation(id, jobs, signal);
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.evalRunId, id));
  if (!run) throw new Error('Expected the committed node run.');
  expect(run).toMatchObject({ status: 'queued', evalNodeId: 'send' });
  expect(await db.select({ nodeId: stepRuns.nodeId }).from(stepRuns).where(eq(stepRuns.runId, run.id)))
    .toEqual([{ nodeId: 'send' }]);
  expect(jobs.enqueue).toHaveBeenCalledTimes(1);
  await processStepJob({ runId: run.id, nodeId: 'send', iteration: 0, attempt: 1 }, redis, () => ({
    status: 'error', error: { code: 'internal', message: 'Test failure', retryable: false }, logs: [], durationMs: 0,
  }), jobs);
  await reconcileEvaluation(id, jobs, signal);
  const next = jobs.pending.shift();
  if (!next) throw new Error('Expected the next item to be queued.');
  await processStepJob(next, redis, executeClaimedStep, jobs);
  await reconcileEvaluation(id, jobs, signal);

  const results = await db.select({ status: evalResults.status }).from(evalResults).where(eq(evalResults.evalRunId, id));
  expect(results.map(({ status }) => status).sort()).toEqual(['failed', 'succeeded']);
  expect(await db.query.evalRuns.findFirst({ where: eq(evalRuns.id, id) })).toMatchObject({ status: 'failed' });
  expect(request).not.toHaveBeenCalled();
}, 60_000);
