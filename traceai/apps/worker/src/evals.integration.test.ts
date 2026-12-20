import { randomUUID } from 'node:crypto';
import { request } from 'node:https';
import { client, datasetItems, datasets, db, evalResults, evalRuns, memberships, publishGates, stepRuns,
  users, workflowRuns, workflowVersions, workflows, workspaces } from '@traceai/db';
import type { EvalScore, StepJob } from '@traceai/engine';
import { eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { readRun } from '../../api/src/runs';
import { app } from '../../api/src/server';
import type { ScoreEvalJudge } from '../../scheduler/src/eval-judge';
import { reconcileEvaluation } from '../../scheduler/src/evals';
import { executeClaimedStep } from './execute-step';
import { createGraphRedis } from './graph-cache';
import { processStepJob } from './worker';

vi.mock('node:https', { spy: true });

const workspaceId = randomUUID();
const workflowId = randomUUID();
const versionId = randomUUID();
const ownerId = randomUUID();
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
    await tx.insert(users).values({ id: ownerId, name: 'Eval owner', email: `${ownerId}@example.test`, passwordHash: 'unused' });
    await tx.insert(workspaces).values({ id: workspaceId, name: 'Evaluation execution tests' });
    await tx.insert(memberships).values({ workspaceId, userId: ownerId, role: 'owner' });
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
    await app.close();
    await db.transaction(async (tx) => {
      await tx.delete(publishGates).where(eq(publishGates.workflowId, workflowId));
      await tx.delete(datasets).where(eq(datasets.workspaceId, workspaceId));
      await tx.delete(stepRuns).where(inArray(stepRuns.runId, runs));
      await tx.delete(workflowRuns).where(eq(workflowRuns.workflowId, workflowId));
      await tx.delete(workflowVersions).where(eq(workflowVersions.workflowId, workflowId));
      await tx.delete(workflows).where(eq(workflows.id, workflowId));
      await tx.delete(memberships).where(eq(memberships.workspaceId, workspaceId));
      await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
      await tx.delete(users).where(eq(users.id, ownerId));
    });
  } finally {
    redis.disconnect();
    await client.end();
  }
}, 60_000);

type SeedOptions = {
  nodeId?: string;
  scorers?: typeof evalRuns.$inferInsert['scorers'];
  inputs?: unknown[];
  expectedOutputs?: unknown[];
};

const preserveJsonNull = (value: unknown) => value === null ? sql`'null'::jsonb` : value;

async function seedEvaluation(concurrency: number, examples: number, options: SeedOptions = {}) {
  const { nodeId, scorers, inputs, expectedOutputs } = options;
  const datasetId = randomUUID();
  const id = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(datasets).values({ id: datasetId, workspaceId, name: 'Evaluation cases' });
    const items = await tx.insert(datasetItems).values(Array.from({ length: examples }, (_, index) => ({
      datasetId, input: inputs ? preserveJsonNull(inputs[index]) : { index },
    }))).returning({ id: datasetItems.id, input: datasetItems.input });
    await tx.insert(evalRuns).values({ id, workspaceId, datasetId, workflowId, versionId,
      targetType: nodeId ? 'node' : 'workflow_version', nodeId, concurrency, scorers });
    await tx.insert(evalResults).values(items.map((item, index) => ({
      evalRunId: id, datasetId, datasetItemId: item.id, input: preserveJsonNull(item.input),
      expectedOutput: preserveJsonNull(expectedOutputs?.[index]),
    })));
  });
  return id;
}

function jobQueue() {
  const pending: StepJob[] = [];
  return { pending, enqueue: vi.fn(async (jobs: StepJob[]) => { pending.push(...jobs); }) };
}

it('safely evaluates an unnumbered publish candidate and promotes only the passing version', async () => {
  await app.ready();
  const datasetId = randomUUID();
  await db.insert(datasets).values({ id: datasetId, workspaceId, name: 'Publish cases' });
  await db.insert(datasetItems).values({ datasetId, input: { ticket: 1 }, expectedOutput: { status: 201 } });
  await db.insert(publishGates).values({
    workspaceId, workflowId, datasetId, scorers: [{ type: 'exact', config: {} }],
    rule: { type: 'absolute', min_pass_rate: 1 },
  });
  const headers = { authorization: `Bearer ${app.jwt.sign({ sub: ownerId, email: `${ownerId}@example.test` })}` };
  const publish = (payload: Record<string, unknown>) => app.inject({ method: 'POST',
    url: `/api/v1/workflows/${workflowId}/publish`, headers, payload });
  const draftGraph = {
    nodes: definition.nodes.map((node) => ({ ...node, position: { x: 0, y: 0 } })),
    edges: definition.edges,
  };

  for (const expectedStatus of [422, 201]) {
    const staged = await publish({ draftGraph });
    expect(staged.statusCode, staged.body).toBe(202);
    const { evalRunId, reportUrl } = staged.json();
    const jobs = jobQueue();
    await reconcileEvaluation(evalRunId, jobs, signal);
    const job = jobs.pending.shift();
    if (!job) throw new Error('Expected a publish evaluation job.');
    await processStepJob(job, redis, executeClaimedStep, jobs);
    expect(await readRun(job.runId, { workspaceId })).toMatchObject({ run: { mode: 'eval', status: 'succeeded' } });
    await reconcileEvaluation(evalRunId, jobs, signal);
    const completed = await publish({ evalRunId });
    expect(completed.statusCode, completed.body).toBe(expectedStatus);
    if (expectedStatus === 422) {
      expect(completed.json().reportUrl).toBe(reportUrl);
      await db.update(datasetItems).set({ expectedOutput: { status: 200, headers: {}, body: null } })
        .where(eq(datasetItems.datasetId, datasetId));
    } else {
      expect(completed.json().version).toBe(2);
    }
  }
  expect(request).not.toHaveBeenCalled();
}, 60_000);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

it('holds the cap and saves scores, pass status, cost and latency for each result', async () => {
  const output = { status: 200, headers: {}, body: null };
  const id = await seedEvaluation(2, 3, {
    expectedOutputs: [output, { status: 201 }, output],
    scorers: [{ type: 'exact', config: {} }, { type: 'json_schema', config: { schema: { type: 'object' } } }],
  });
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
  const finishedAt = new Date();
  await db.update(workflowRuns).set({ startedAt: new Date(finishedAt.getTime() - 1_250), finishedAt })
    .where(eq(workflowRuns.id, first.runId));
  await reconcileEvaluation(id, jobs, signal);
  expect(await readRuns()).toHaveLength(3);
  expect(jobs.pending).toHaveLength(2);
  for (const job of jobs.pending) await processStepJob(job, redis, executeClaimedStep, jobs);
  await reconcileEvaluation(id, jobs, signal);
  const results = await db.select().from(evalResults).where(eq(evalResults.evalRunId, id));
  expect(results).toHaveLength(3);
  expect(new Set(results.map(({ runId }) => runId)).size).toBe(3);
  for (const result of results) {
    const passed = (result.expectedOutput as { status: number }).status === 200;
    expect(result).toMatchObject({ status: 'succeeded', output, passed, costUsd: '0.000000', latencyMs: expect.any(Number),
      scores: [{ scorer: 'exact', score: passed ? 1 : 0, passed }, { scorer: 'json_schema', score: 1, passed: true }],
    });
  }
  expect(results.find(({ runId }) => runId === first.runId)?.latencyMs).toBe(1_250);
  await reconcileEvaluation(id, jobs, signal);
  expect(await db.select().from(evalResults).where(eq(evalResults.evalRunId, id))).toEqual(expect.arrayContaining(results));
  expect(await db.query.evalRuns.findFirst({ where: eq(evalRuns.id, id) })).toMatchObject({ status: 'succeeded' });
  expect(request).not.toHaveBeenCalled();
}, 60_000);

it('keeps a queued node run after dispatch fails and processes later items after a failure', async () => {
  const id = await seedEvaluation(1, 2, { nodeId: 'send' });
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

  const results = await db.select().from(evalResults).where(eq(evalResults.evalRunId, id));
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: 'failed', passed: false, scores: [], costUsd: '0.000000' }),
    expect.objectContaining({ status: 'succeeded', passed: null, scores: [], costUsd: '0.000000' }),
  ]));
  expect(await db.query.evalRuns.findFirst({ where: eq(evalRuns.id, id) })).toMatchObject({ status: 'failed' });
  expect(request).not.toHaveBeenCalled();
}, 60_000);

it('grades a recorded JSON null and keeps a missing expectation distinct', async () => {
  const id = await seedEvaluation(2, 2, {
    nodeId: 'start', inputs: [null, null], expectedOutputs: [null], scorers: [{ type: 'exact', config: {} }],
  });
  const jobs = jobQueue();
  await reconcileEvaluation(id, jobs, signal);
  await reconcileEvaluation(id, jobs, signal);
  const results = await db.select({
    output: evalResults.output, hasOutput: isNotNull(evalResults.output),
    hasExpected: isNotNull(evalResults.expectedOutput), passed: evalResults.passed, scores: evalResults.scores,
  }).from(evalResults).where(eq(evalResults.evalRunId, id));
  expect(results).toEqual(expect.arrayContaining([
    { output: null, hasOutput: true, hasExpected: true, passed: true, scores: [{ scorer: 'exact', score: 1, passed: true }] },
    { output: null, hasOutput: true, hasExpected: false, passed: false,
      scores: [{ scorer: 'exact', score: 0, passed: false, reasoning: 'No expected output was configured for this item.' }] },
  ]));
  expect(jobs.enqueue).not.toHaveBeenCalled();
}, 60_000);

it('leaves cost and latency unknown when the linked execution was removed', async () => {
  const id = await seedEvaluation(1, 1, { scorers: [{ type: 'numeric', config: { operator: '>=', threshold: 0 } }] });
  const jobs = jobQueue();
  await reconcileEvaluation(id, jobs, signal);
  const runId = jobs.pending[0]?.runId;
  if (!runId) throw new Error('Expected an evaluation job.');
  await db.transaction(async (tx) => {
    await tx.delete(stepRuns).where(eq(stepRuns.runId, runId));
    await tx.delete(workflowRuns).where(eq(workflowRuns.id, runId));
  });
  await reconcileEvaluation(id, jobs, signal);
  const [result] = await db.select().from(evalResults).where(eq(evalResults.evalRunId, id));
  expect(result).toMatchObject({ status: 'failed', runId: null, output: null, passed: false, costUsd: null, latencyMs: null,
    scores: [{ scorer: 'numeric', score: 0, passed: false, reasoning: 'No output was recorded.' }],
  });
}, 60_000);

it('reserves a judge claim and a slot until the fractional grade is saved', async () => {
  const output = { status: 200, headers: {}, body: null };
  const config = { model: 'test-judge', rubric: 'Assess the result.', passThreshold: 0.6 };
  const id = await seedEvaluation(1, 2, {
    expectedOutputs: [output, output], scorers: [{ type: 'exact', config: {} }, { type: 'llm_judge', config }],
  });
  const jobs = jobQueue();
  const started = deferred<void>();
  const response = deferred<EvalScore>();
  const grade = { scorer: 'llm_judge', score: 0.75, passed: true, reasoning: 'The answer satisfies the rubric.' };
  const judge = vi.fn<ScoreEvalJudge>().mockResolvedValue(grade).mockImplementationOnce(async () => {
    started.resolve();
    return response.promise;
  });
  const reconcile = () => reconcileEvaluation(id, jobs, signal, undefined, judge);

  await reconcile();
  const first = jobs.pending.shift();
  if (!first) throw new Error('Expected the first item.');
  await processStepJob(first, redis, executeClaimedStep, jobs);
  const grading = reconcile();
  try {
    await Promise.race([started.promise, grading.then(() => { throw new Error('The judge never started.'); })]);
    await reconcile();
    expect(judge).toHaveBeenCalledTimes(1);
    expect(judge).toHaveBeenCalledWith(config, expect.objectContaining({ output, expectedOutput: output }), expect.any(AbortSignal));
    expect(jobs.pending).toHaveLength(0);
    expect(await db.query.evalResults.findFirst({ where: eq(evalResults.runId, first.runId) })).toMatchObject({
      status: 'running', judgeDeadlineAt: expect.any(Date),
    });
  } finally {
    response.resolve(grade);
    await grading;
  }
  const result = await db.query.evalResults.findFirst({ where: eq(evalResults.runId, first.runId) });
  expect(result).toMatchObject({
    status: 'succeeded', passed: true, costUsd: '0.000000', judgeDeadlineAt: null,
    scores: [{ scorer: 'exact', score: 1, passed: true }, grade],
  });
  await reconcile();
  expect(jobs.pending).toHaveLength(1);
  expect(judge).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
}, 60_000);

it('records an expired judge attempt as failed without calling the provider again', async () => {
  const id = await seedEvaluation(1, 1, {
    scorers: [{ type: 'llm_judge', config: { model: 'test-judge', rubric: 'Assess accuracy.' } }],
  });
  const jobs = jobQueue();
  const judge = vi.fn<ScoreEvalJudge>();
  await reconcileEvaluation(id, jobs, signal, undefined, judge);
  const job = jobs.pending.shift();
  if (!job) throw new Error('Expected an evaluation item.');
  await processStepJob(job, redis, executeClaimedStep, jobs);
  await db.update(evalResults).set({ judgeDeadlineAt: sql`clock_timestamp() - interval '1 second'` })
    .where(eq(evalResults.runId, job.runId));
  await reconcileEvaluation(id, jobs, signal, undefined, judge);
  expect(judge).not.toHaveBeenCalled();
  expect(await db.query.evalResults.findFirst({ where: eq(evalResults.runId, job.runId) })).toMatchObject({
    status: 'succeeded', passed: false, judgeDeadlineAt: null,
    scores: [{ scorer: 'llm_judge', score: 0, passed: false, reasoning: expect.stringContaining('expired') }],
  });
}, 60_000);
