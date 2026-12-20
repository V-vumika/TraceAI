import { randomUUID } from 'node:crypto';
import { datasetItems, datasets, db, evalResults, evalRuns, memberships, stepRuns, users, workflowRuns, workflowVersions, workflows, workspaces } from '@traceai/db';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { app } from './server';

const workspaceId = randomUUID();
const otherWorkspaceId = randomUUID();
const workflowId = randomUUID();
const otherWorkflowId = randomUUID();
const ownerId = randomUUID();
const memberId = randomUUID();
const outsiderId = randomUUID();
const versionId = randomUUID();
const evalVersionId = randomUUID();
const foreignEvalVersionId = randomUUID();
const recordedRunId = randomUUID();
const inferredRunId = randomUUID();
const failedRunId = randomUUID();
const activeRunId = randomUUID();
const foreignRunId = randomUUID();
const failedStepId = randomUUID();
const uncapturedStepId = randomUUID();
const nullOutputStepId = randomUUID();
const runIds = [recordedRunId, inferredRunId, failedRunId, activeRunId, foreignRunId];
const workspaceIds = [workspaceId, otherWorkspaceId];
const userIds = [ownerId, memberId, outsiderId];

const datasetsPath = `/api/v1/workspaces/${workspaceId}/datasets`;
const datasetPath = (id: string) => `/api/v1/datasets/${id}`;
const itemsPath = (id: string) => `${datasetPath(id)}/items`;
const itemPath = (datasetId: string, itemId: string) => `${itemsPath(datasetId)}/${itemId}`;
const auth = (id = ownerId) => ({
  authorization: 'Bearer ' + app.jwt.sign({ sub: id, email: `${id}@example.test` }),
});

beforeAll(async () => {
  await app.ready();
  await db.transaction(async (tx) => {
    await tx.insert(users).values(userIds.map((id) => ({
      id, name: 'Dataset test', email: `${id}@example.test`, passwordHash: 'unused',
    })));
    await tx.insert(workspaces).values(workspaceIds.map((id) => ({ id, name: 'Dataset test workspace' })));
    await tx.insert(memberships).values([
      { userId: ownerId, workspaceId, role: 'owner' },
      { userId: memberId, workspaceId, role: 'member' },
      { userId: outsiderId, workspaceId: otherWorkspaceId, role: 'owner' },
    ]);
    await tx.insert(workflows).values([
      { id: workflowId, workspaceId, name: 'Local workflow', definition: {} },
      { id: otherWorkflowId, workspaceId: otherWorkspaceId, name: 'Other workflow', definition: {} },
    ]);
    await tx.insert(workflowVersions).values({ id: versionId, workflowId, definition: {
      edges: [
        { source: 'choose', target: 'selected', sourceHandle: 'yes' },
        { source: 'choose', target: 'skipped', sourceHandle: 'no' },
        { source: 'selected', target: 'result' },
      ],
    } });
    const definition = { nodes: [{ id: 'trigger', data: { nodeType: 'manual-trigger' } }], edges: [] };
    await tx.insert(workflowVersions).values([
      { id: evalVersionId, workflowId, version: 1, definition },
      { id: foreignEvalVersionId, workflowId: otherWorkflowId, version: 1, definition },
    ]);
    await tx.insert(workflowRuns).values([
      { id: recordedRunId, workflowId, status: 'succeeded', input: { id: 1 }, output: { fromRun: true } },
      { id: inferredRunId, workflowId, workflowVersionId: versionId, status: 'succeeded', input: [0, false] },
      { id: failedRunId, workflowId, status: 'failed', input: { id: 2 } },
      { id: activeRunId, workflowId, status: 'running' },
      { id: foreignRunId, workflowId: otherWorkflowId, status: 'succeeded' },
    ]);
    await tx.insert(stepRuns).values([
      { runId: inferredRunId, nodeId: 'choose', status: 'succeeded', branch: 'yes', output: 'branch metadata' },
      { runId: inferredRunId, nodeId: 'selected', status: 'succeeded', output: 'intermediate' },
      { runId: inferredRunId, nodeId: 'skipped', status: 'skipped' },
      { runId: inferredRunId, nodeId: 'result', status: 'succeeded', output: 'earlier iteration' },
      { runId: inferredRunId, nodeId: 'result', iteration: 1, status: 'succeeded', output: false },
      { id: nullOutputStepId, runId: inferredRunId, nodeId: 'second-result', status: 'succeeded', inputCaptured: true },
      { id: failedStepId, runId: failedRunId, nodeId: 'failed', status: 'failed', input: sql`'null'::jsonb`, inputCaptured: true },
      { id: uncapturedStepId, runId: failedRunId, nodeId: 'uncaptured', status: 'failed', inputCaptured: false },
    ]);
  });
});

afterAll(async () => {
  await app.close();
  await db.transaction(async (tx) => {
    await tx.delete(datasets).where(inArray(datasets.workspaceId, workspaceIds));
    await tx.delete(stepRuns).where(inArray(stepRuns.runId, runIds));
    await tx.delete(workflowRuns).where(inArray(workflowRuns.id, runIds));
    await tx.delete(workflowVersions).where(inArray(workflowVersions.id, [versionId, evalVersionId, foreignEvalVersionId]));
    await tx.delete(memberships).where(inArray(memberships.workspaceId, workspaceIds));
    await tx.delete(workflows).where(inArray(workflows.id, [workflowId, otherWorkflowId]));
    await tx.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    await tx.delete(users).where(inArray(users.id, userIds));
  });
});

async function createDataset() {
  const response = await app.inject({
    method: 'POST', url: datasetsPath, headers: auth(memberId),
    payload: { name: '  Ticket regression cases  ', description: 'Saved examples', targetWorkflowId: workflowId },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ dataset: { id: string } }>().dataset;
}

async function createItem(datasetId: string, payload: Record<string, unknown>) {
  const response = await app.inject({ method: 'POST', url: itemsPath(datasetId), headers: auth(memberId), payload });
  expect(response.statusCode).toBe(201);
  return response.json<{ item: { id: string } }>().item;
}

it('queues a scoped evaluation with stable input and expectation snapshots', async () => {
  const dataset = await createDataset();
  const url = `${datasetPath(dataset.id)}/evals`;
  const scorers = [
    { type: 'exact', config: {} }, { type: 'contains', config: { value: 'pass' } },
    { type: 'regex', config: { pattern: '^ticket-[0-9]+$', flags: 'i' } },
    { type: 'json_schema', config: { schema: { type: 'object' } } },
    { type: 'numeric', config: { operator: '>=', threshold: 5 } },
    { type: 'llm_judge', config: { model: 'test-judge', rubric: 'Assess clarity.', passThreshold: 0.7 } },
  ];
  const payload = { target: { versionId: evalVersionId }, concurrency: 2, scorers };
  const start = (body: Record<string, unknown>, userId = memberId) =>
    app.inject({ method: 'POST', url, headers: auth(userId), payload: body });
  expect((await start(payload)).statusCode).toBe(422);
  const item = await createItem(dataset.id, { input: { example: 1 }, expectedOutput: null });
  await createItem(dataset.id, { input: false });
  expect((await start(payload, outsiderId)).statusCode).toBe(404);
  expect((await start({ target: { versionId: foreignEvalVersionId } })).statusCode).toBe(404);
  expect((await start({ target: { versionId } })).statusCode).toBe(404);
  expect((await start({ target: { versionId: evalVersionId, nodeId: 'missing' } })).statusCode).toBe(422);
  expect((await start({ ...payload, concurrency: 21 })).statusCode).toBe(400);
  const invalid = await start({ ...payload, scorers: [scorers[0], { type: 'regex', config: { pattern: '[' } }] });
  expect(invalid.statusCode).toBe(400);
  expect(invalid.json().detail).toContain('Scorer 2');
  expect((await start({ ...payload, scorers: [{ type: 'unknown' }] })).statusCode).toBe(400);
  const invalidJudge = await start({ ...payload, scorers: [{ type: 'llm_judge', config: { model: 'test-judge' } }] });
  expect(invalidJudge.statusCode).toBe(400);
  expect(invalidJudge.json().detail).toContain('rubric');
  expect(await db.select().from(evalRuns).where(eq(evalRuns.datasetId, dataset.id))).toEqual([]);

  const response = await start(payload);
  expect(response.statusCode, response.body).toBe(202);
  const { evalRun, itemCount } = response.json();
  expect(itemCount).toBe(2);
  expect(evalRun).toMatchObject({ versionId: evalVersionId, datasetId: dataset.id, concurrency: 2, status: 'queued', scorers });
  await app.inject({ method: 'PATCH', url: itemPath(dataset.id, item.id), headers: auth(), payload: { input: 7 } });
  const snapshots = await db.select({
    input: evalResults.input, expectedOutput: evalResults.expectedOutput,
    hasExpectedOutput: isNotNull(evalResults.expectedOutput),
  }).from(evalResults).where(eq(evalResults.evalRunId, evalRun.id));
  expect(snapshots).toEqual(expect.arrayContaining([
    { input: { example: 1 }, expectedOutput: null, hasExpectedOutput: true },
    { input: false, expectedOutput: null, hasExpectedOutput: false },
  ]));
  const statusUrl = `/api/v1/evals/${evalRun.id}?limit=1`;
  expect((await app.inject({ url: statusUrl, headers: auth(outsiderId) })).statusCode).toBe(404);
  expect((await app.inject({ url: statusUrl, headers: auth() })).json()).toMatchObject({
    evalRun: { id: evalRun.id, status: 'queued' },
    results: [{ runId: null, status: 'pending', scores: [], passed: null, costUsd: null, latencyMs: null }], nextOffset: 1,
    summary: { itemCount: 2, finishedCount: 0, gradedCount: 0, passedCount: 0, passRate: null,
      meanScore: null, costUsd: null, costCount: 0, medianLatencyMs: null },
  });

  const itemRunId = randomUUID();
  runIds.push(itemRunId);
  await db.insert(workflowRuns).values({
    id: itemRunId, workflowId, workflowVersionId: evalVersionId, status: 'succeeded', evalRunId: evalRun.id,
  });
  const scores = [{ scorer: 'exact', score: 1, passed: true }];
  await db.update(evalResults).set({ runId: itemRunId, status: 'succeeded', scores, passed: true, costUsd: '0', latencyMs: 37 })
    .where(and(eq(evalResults.evalRunId, evalRun.id), eq(evalResults.datasetItemId, item.id)));
  const results = await app.inject({ url: `/api/v1/evals/${evalRun.id}`, headers: auth() });
  expect(results.json().results).toContainEqual(expect.objectContaining({
    datasetItemId: item.id, runId: itemRunId, status: 'succeeded', scores, passed: true, costUsd: '0.000000', latencyMs: 37,
  }));
  const rerun = await app.inject({ method: 'POST', url: `/api/v1/runs/${itemRunId}/rerun`, headers: auth() });
  expect(rerun.statusCode).toBe(422);
  expect(rerun.json().detail).toContain('dataset evaluation');
});

it('reports whole-eval metrics on every page and allows scoped access to saved item snapshots', async () => {
  const dataset = await createDataset();
  const first = await createItem(dataset.id, { input: { category: 'billing' }, expectedOutput: null });
  const second = await createItem(dataset.id, { input: 'refund' });
  const third = await createItem(dataset.id, { input: 'still running' });
  await createItem(dataset.id, { input: 'pending' });
  const startUrl = `${datasetPath(dataset.id)}/evals`;
  const start = () => app.inject({ method: 'POST', url: startUrl, headers: auth(),
    payload: { target: { versionId: evalVersionId } } });
  const earlier = await start();
  const later = await start();
  expect(earlier.statusCode).toBe(202);
  expect(later.statusCode).toBe(202);
  const { evalRun: { id } } = later.json();
  const list = await app.inject({ url: `${startUrl}?limit=1`, headers: auth(memberId) });
  expect(list.json()).toMatchObject({ evalRuns: [{ id, versionNumber: 1, workflowName: 'Local workflow' }], nextOffset: 1 });
  expect((await app.inject({ url: startUrl, headers: auth(outsiderId) })).statusCode).toBe(404);

  const itemScope = (itemId: string) => and(eq(evalResults.evalRunId, id), eq(evalResults.datasetItemId, itemId));
  await db.update(evalResults).set({ status: 'succeeded', output: sql`'null'::jsonb`, passed: true, costUsd: '0.012345', latencyMs: 120,
    scores: [{ scorer: 'llm_judge', score: 0.8, passed: true }, { scorer: 'exact', score: 1, passed: true }],
  }).where(itemScope(first.id));
  await db.update(evalResults).set({ status: 'failed', passed: false, costUsd: '0.000001', latencyMs: 300,
    scores: [{ scorer: 'llm_judge', score: 0.2, passed: false, reasoning: 'The response was incomplete.' }],
  }).where(itemScope(second.id));
  await db.update(evalResults).set({ status: 'succeeded' }).where(itemScope(third.id));

  const reportUrl = `/api/v1/evals/${id}`;
  const page1 = await app.inject({ url: `${reportUrl}?limit=1`, headers: auth() });
  const page2 = await app.inject({ url: `${reportUrl}?limit=1&offset=1`, headers: auth() });
  expect(page1.statusCode).toBe(200);
  expect(page2.statusCode).toBe(200);
  const report = page1.json();
  expect(report).toMatchObject({ datasetName: 'Ticket regression cases', workflowName: 'Local workflow', versionNumber: 1, nextOffset: 1 });
  expect(report.results).toHaveLength(1);
  expect(report.summary).toMatchObject({ itemCount: 4, finishedCount: 3, gradedCount: 2, passedCount: 1,
    passRate: 0.5, meanScore: expect.closeTo(2 / 3), costUsd: '0.012346', costCount: 2, medianLatencyMs: 210 });
  expect(page2.json().summary).toEqual(report.summary);

  const itemUrl = `${reportUrl}/items/${first.id}`;
  await app.inject({ method: 'PATCH', url: itemPath(dataset.id, first.id), headers: auth(), payload: { input: 'edited' } });
  expect((await app.inject({ url: itemUrl, headers: auth() })).json()).toEqual({
    input: { category: 'billing' }, output: null, hasOutput: true, expectedOutput: null, hasExpectedOutput: true,
  });
  expect((await app.inject({ url: `${reportUrl}/items/${second.id}`, headers: auth() })).json())
    .toMatchObject({ output: null, hasOutput: false, expectedOutput: null, hasExpectedOutput: false });
  expect((await app.inject({ url: itemUrl, headers: auth(outsiderId) })).statusCode).toBe(404);
  expect((await app.inject({ url: `${reportUrl}/items/${randomUUID()}`, headers: auth() })).statusCode).toBe(404);
});

function importItems(datasetId: string, payload: Record<string, unknown>, userId = memberId) {
  return app.inject({ method: 'POST', url: `${itemsPath(datasetId)}/from-runs`, headers: auth(userId), payload });
}

it('allows workspace members to create, find, edit and delete datasets', async () => {
  const dataset = await createDataset();
  expect(dataset).toMatchObject({
    workspaceId, name: 'Ticket regression cases', description: 'Saved examples', targetWorkflowId: workflowId,
  });
  const list = await app.inject({ url: datasetsPath, headers: auth() });
  expect(list.statusCode).toBe(200);
  expect(list.json().datasets).toContainEqual(dataset);
  const read = await app.inject({ url: datasetPath(dataset.id), headers: auth(memberId) });
  expect(read.headers['cache-control']).toBe('no-store');
  expect(read.json()).toEqual({ dataset });

  const patch = await app.inject({
    method: 'PATCH', url: datasetPath(dataset.id), headers: auth(memberId),
    payload: { name: 'Updated cases', description: null, targetWorkflowId: null },
  });
  expect(patch.statusCode).toBe(200);
  expect(patch.json().dataset).toMatchObject({ id: dataset.id, name: 'Updated cases', description: null, targetWorkflowId: null });

  const item = await createItem(dataset.id, { input: { ticket: 'missing access' } });
  const deleted = await app.inject({ method: 'DELETE', url: datasetPath(dataset.id), headers: auth(memberId) });
  expect(deleted.statusCode).toBe(204);
  expect(await db.query.datasetItems.findFirst({ where: eq(datasetItems.id, item.id) })).toBeUndefined();
  expect((await app.inject({ url: datasetPath(dataset.id), headers: auth() })).statusCode).toBe(404);
});

it('supports item CRUD, JSON null, and clearing the expected output', async () => {
  const dataset = await createDataset();
  const item = await createItem(dataset.id, { input: null, expectedOutput: null, tags: ['  smoke  '] });
  expect(item).toMatchObject({ datasetId: dataset.id, input: null, expectedOutput: null, hasExpectedOutput: true, tags: ['smoke'] });
  const read = await app.inject({ url: itemPath(dataset.id, item.id), headers: auth() });
  expect(read.json()).toEqual({ item });

  const patch = await app.inject({
    method: 'PATCH', url: itemPath(dataset.id, item.id), headers: auth(memberId),
    payload: { input: [false, 0, ''], clearExpectedOutput: true, tags: [] },
  });
  expect(patch.statusCode).toBe(200);
  expect(patch.json().item).toMatchObject({
    id: item.id, input: [false, 0, ''], expectedOutput: null, hasExpectedOutput: false, tags: [],
  });
  const jsonOutput = await app.inject({
    method: 'PATCH', url: itemPath(dataset.id, item.id), headers: auth(),
    payload: { expectedOutput: false },
  });
  expect(jsonOutput.json().item).toMatchObject({ expectedOutput: false, hasExpectedOutput: true });
  expect((await app.inject({ method: 'DELETE', url: itemPath(dataset.id, item.id), headers: auth(memberId) })).statusCode).toBe(204);
  expect((await app.inject({ url: itemPath(dataset.id, item.id), headers: auth() })).statusCode).toBe(404);
});

it('lists dataset items in pages and distinguishes unset expectations', async () => {
  const dataset = await createDataset();
  const first = await createItem(dataset.id, { input: 'first' });
  const second = await createItem(dataset.id, { input: 0, expectedOutput: { pass: true } });
  expect(first).toMatchObject({ expectedOutput: null, hasExpectedOutput: false });
  const pageOne = await app.inject({ url: `${itemsPath(dataset.id)}?limit=1`, headers: auth() });
  const pageTwo = await app.inject({ url: `${itemsPath(dataset.id)}?limit=1&offset=1`, headers: auth() });
  expect(pageOne.json().nextOffset).toBe(1);
  expect(pageTwo.json().nextOffset).toBeNull();
  expect([pageOne.json().items[0], pageTwo.json().items[0]]).toEqual(expect.arrayContaining([first, second]));
  expect((await app.inject({ url: `${itemsPath(dataset.id)}?limit=101`, headers: auth() })).statusCode).toBe(400);
});

it('hides datasets and items from outsiders and checks the parent on item requests', async () => {
  const dataset = await createDataset();
  const otherDataset = await createDataset();
  const item = await createItem(dataset.id, { input: 'sample' });
  expect((await app.inject({ url: datasetsPath })).statusCode).toBe(401);
  expect((await app.inject({ url: datasetsPath, headers: auth(outsiderId) })).statusCode).toBe(404);
  for (const [method, url, payload] of [
    ['GET', datasetPath(dataset.id), undefined],
    ['PATCH', datasetPath(dataset.id), { name: 'Changed' }],
    ['DELETE', datasetPath(dataset.id), undefined],
    ['POST', itemsPath(dataset.id), { input: true }],
    ['GET', itemsPath(dataset.id), undefined],
    ['GET', itemPath(dataset.id, item.id), undefined],
    ['PATCH', itemPath(dataset.id, item.id), { input: 'Changed' }],
    ['DELETE', itemPath(dataset.id, item.id), undefined],
  ] as const) {
    const response = await app.inject({ method, url, headers: auth(outsiderId), payload });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/problem+json');
  }
  const wrongParent = await app.inject({
    method: 'PATCH', url: itemPath(otherDataset.id, item.id), headers: auth(), payload: { input: 'Wrong dataset' },
  });
  expect(wrongParent.statusCode).toBe(404);
  expect((await app.inject({ url: itemPath(dataset.id, item.id), headers: auth() })).json().item).toEqual(item);
});

it('rejects invalid payloads and cross-workspace target workflows', async () => {
  const dataset = await createDataset();
  const item = await createItem(dataset.id, { input: {} });
  const foreignWorkflow = { name: 'Foreign target', targetWorkflowId: otherWorkflowId };
  expect((await app.inject({ method: 'POST', url: datasetsPath, headers: auth(), payload: foreignWorkflow })).statusCode).toBe(404);
  expect((await app.inject({ method: 'PATCH', url: datasetPath(dataset.id), headers: auth(), payload: foreignWorkflow })).statusCode).toBe(404);
  expect((await app.inject({ url: datasetPath(dataset.id), headers: auth() })).json().dataset).toEqual(dataset);
  for (const payload of [{ expectedOutput: null }, { input: 1, sourceRunId: randomUUID() }]) {
    expect((await app.inject({ method: 'POST', url: itemsPath(dataset.id), headers: auth(), payload })).statusCode).toBe(400);
  }
  for (const payload of [{}, { expectedOutput: null, clearExpectedOutput: true }]) {
    expect((await app.inject({ method: 'PATCH', url: itemPath(dataset.id, item.id), headers: auth(), payload })).statusCode).toBe(400);
  }
});

it('copies finished runs in request order and saves their actual outputs as expectations on request', async () => {
  const dataset = await createDataset();
  const imported = await importItems(dataset.id, {
    runIds: [inferredRunId, recordedRunId, inferredRunId], markExpected: true,
  });
  expect(imported.statusCode).toBe(201);
  const { items } = imported.json();
  expect(items).toMatchObject([
    {
      sourceRunId: inferredRunId, sourceStepId: null, input: [0, false],
      actualOutput: { result: false, 'second-result': null },
      expectedOutput: { result: false, 'second-result': null },
      hasActualOutput: true, hasExpectedOutput: true,
    },
    {
      sourceRunId: recordedRunId, sourceStepId: null, input: { id: 1 },
      actualOutput: { fromRun: true }, expectedOutput: { fromRun: true },
      hasActualOutput: true, hasExpectedOutput: true,
    },
  ]);
  const read = await app.inject({ url: itemPath(dataset.id, items[0].id), headers: auth() });
  expect(read.json().item).toEqual(items[0]);
});

it('saves the failed step input and distinguishes a recorded JSON null from a missing result', async () => {
  const dataset = await createDataset();
  const failed = await importItems(dataset.id, { stepIds: [failedStepId] });
  expect(failed.statusCode).toBe(201);
  expect(failed.json().items).toMatchObject([{
    sourceRunId: failedRunId, sourceStepId: failedStepId, input: null,
    actualOutput: null, expectedOutput: null, hasActualOutput: false, hasExpectedOutput: false,
  }]);
  const succeeded = await importItems(dataset.id, { stepIds: [nullOutputStepId], markExpected: true });
  expect(succeeded.statusCode).toBe(201);
  expect(succeeded.json().items).toMatchObject([{
    sourceRunId: inferredRunId, sourceStepId: nullOutputStepId, input: null,
    actualOutput: null, expectedOutput: null, hasActualOutput: true, hasExpectedOutput: true,
  }]);
});

it('rejects inaccessible or unavailable sources without saving any part of the request', async () => {
  const dataset = await createDataset();
  expect((await importItems(dataset.id, { runIds: [recordedRunId] }, outsiderId)).statusCode).toBe(404);
  expect((await importItems(dataset.id, { runIds: [recordedRunId, foreignRunId] })).statusCode).toBe(404);
  expect((await importItems(dataset.id, { runIds: [activeRunId] })).statusCode).toBe(422);
  expect((await importItems(dataset.id, { stepIds: [uncapturedStepId] })).statusCode).toBe(422);
  expect((await importItems(dataset.id, { runIds: [recordedRunId], stepIds: [failedStepId] })).statusCode).toBe(400);
  expect((await importItems(dataset.id, { stepIds: [nullOutputStepId, failedStepId], markExpected: true })).statusCode).toBe(422);
  expect((await app.inject({ url: itemsPath(dataset.id), headers: auth() })).json().items).toEqual([]);
});

it('imports mapped items atomically with the same JSON values and workspace scope as item CRUD', async () => {
  const dataset = await createDataset();
  const url = `${itemsPath(dataset.id)}/import`;
  const importBatch = (items: Record<string, unknown>[], userId = memberId) =>
    app.inject({ method: 'POST', url, headers: auth(userId), payload: { items } });

  expect((await importBatch([{ input: 0 }], outsiderId)).statusCode).toBe(404);
  const invalid = await importBatch([{ input: 1 }, { expectedOutput: false }]);
  expect(invalid.statusCode).toBe(400);
  expect(invalid.json().detail).toContain('Item 2');
  expect((await importBatch([{ input: {}, sourceRunId: recordedRunId }])).statusCode).toBe(400);
  expect((await importBatch([])).statusCode).toBe(400);
  expect((await importBatch(Array.from({ length: 501 }, () => ({ input: null })))).statusCode).toBe(400);
  expect((await app.inject({ url: itemsPath(dataset.id), headers: auth() })).json().items).toEqual([]);

  const result = await importBatch([{ input: null, expectedOutput: null, tags: [' smoke '] }, { input: [false, ''] }]);
  expect(result.statusCode).toBe(201);
  expect(result.json()).toEqual({ imported: 2 });
  expect((await app.inject({ url: itemsPath(dataset.id), headers: auth() })).json().items).toEqual(expect.arrayContaining([
    expect.objectContaining({ input: null, expectedOutput: null, hasExpectedOutput: true, tags: ['smoke'], sourceRunId: null }),
    expect.objectContaining({ input: [false, ''], expectedOutput: null, hasExpectedOutput: false }),
  ]));
});

it('compares matching evaluation snapshots across pages and scopes both reports', async () => {
  const dataset = await createDataset();
  const otherDataset = await createDataset();
  const [foreignDataset] = await db.insert(datasets).values({ workspaceId: otherWorkspaceId, name: 'Private cases' }).returning();
  const scorers = [{ type: 'numeric', config: { min: 0, max: 1 } }];
  const local = { workspaceId, workflowId, versionId: evalVersionId, targetType: 'workflow_version' as const, scorers };
  const [baseline, candidate, differentScorers, unrelated, foreign] = await db.insert(evalRuns).values([
    { ...local, datasetId: dataset.id, status: 'succeeded' },
    { ...local, datasetId: dataset.id, status: 'running' },
    { ...local, datasetId: dataset.id, scorers: [{ type: 'numeric', config: { min: 0.5, max: 1 } }] },
    { ...local, datasetId: otherDataset.id },
    { ...local, workspaceId: otherWorkspaceId, workflowId: otherWorkflowId, versionId: foreignEvalVersionId, datasetId: foreignDataset!.id },
  ]).returning();
  const grader = (passed: boolean, score: number) => ({
    passed, scores: [{ scorer: 'numeric', passed, score, reasoning: `Recorded score ${score}` }],
  });
  const cases = [
    { a: grader(false, 0.7), b: grader(true, 0.5), change: 'improved' },
    { a: grader(true, 0.5), b: grader(false, 0.7), change: 'regressed' },
    { a: grader(true, 0.5), b: grader(true, 0.7), change: 'improved' },
    { a: grader(false, 0.7), b: grader(false, 0.5), change: 'regressed' },
    { a: grader(true, 0.5), b: grader(true, 0.5), change: 'unchanged' },
    { a: grader(true, 0.5), b: { ...grader(false, 0), expectedOutput: sql`'null'::jsonb` }, change: 'not_comparable', reason: 'changed_item' },
    { a: grader(true, 0.5), b: { ...grader(false, 0), input: 'edited' }, change: 'not_comparable', reason: 'changed_item' },
    { a: grader(true, 0.5), b: { status: 'running' as const }, change: 'not_comparable', reason: 'unfinished' },
    { a: grader(true, 0.5), b: { passed: null }, change: 'not_comparable', reason: 'ungraded' },
    { a: grader(true, 0.5), b: null, change: 'not_comparable', reason: 'missing_item' },
    { a: null, b: grader(true, 0.5), change: 'not_comparable', reason: 'missing_item' },
  ];
  const items = await db.insert(datasetItems).values(cases.map((_, index) => ({ datasetId: dataset.id, input: { index } }))).returning();
  await db.insert(evalResults).values(cases.flatMap(({ a, b }, index) => {
    const { id: datasetItemId, input } = items[index]!;
    const shared = { datasetId: dataset.id, datasetItemId, input, status: 'succeeded' as const };
    return [
      ...(a ? [{ ...shared, ...a, evalRunId: baseline!.id, costUsd: '0.000001', latencyMs: 100 }] : []),
      ...(b ? [{ ...shared, ...b, evalRunId: candidate!.id, costUsd: '0.000002', latencyMs: 200 }] : []),
    ];
  }));
  await db.insert(evalResults).values({
    datasetId: dataset.id, datasetItemId: items[0]!.id, input: items[0]!.input,
    evalRunId: differentScorers!.id, status: 'succeeded', ...grader(true, 1),
  });

  const url = (a: string, b: string, page = '') => `/api/v1/evals/compare?a=${a}&b=${b}${page}`;
  const pair = url(baseline!.id, candidate!.id);
  const first = await app.inject({ url: `${pair}&limit=3`, headers: auth(memberId) });
  expect(first.statusCode, first.body).toBe(200);
  expect(first.json()).toMatchObject({
    baseline: { evalRun: { id: baseline!.id }, summary: { itemCount: 10, costUsd: '0.000010', medianLatencyMs: 100 } },
    candidate: { evalRun: { id: candidate!.id }, summary: { itemCount: 10, costUsd: '0.000020', medianLatencyMs: 200 } },
    nextOffset: 3, sameScorers: true,
  });
  const second = await app.inject({ url: `${pair}&limit=10&offset=3`, headers: auth(memberId) });
  expect(second.statusCode, second.body).toBe(200);
  expect(second.json().nextOffset).toBeNull();
  expect(second.json().baseline.summary).toEqual(first.json().baseline.summary);
  expect(second.json().candidate.summary).toEqual(first.json().candidate.summary);
  const rows = [...first.json().results, ...second.json().results];
  expect(rows).toHaveLength(cases.length);
  cases.forEach(({ a, b, change, reason }, index) => {
    const item = rows.find(({ datasetItemId }) => datasetItemId === items[index]!.id);
    expect(item).toMatchObject({ change, ...(reason ? { reason } : {}) });
    expect(item.baseline === null).toBe(a === null);
    expect(item.candidate === null).toBe(b === null);
    for (const side of [item.baseline, item.candidate]) {
      if (!side) continue;
      expect(side).not.toHaveProperty('input');
      expect(side).not.toHaveProperty('expectedOutput');
    }
  });
  expect(rows.find(({ datasetItemId }) => datasetItemId === items[0]!.id).candidate.scores[0].reasoning).toBe('Recorded score 0.5');
  const reversed = await app.inject({ url: url(candidate!.id, baseline!.id), headers: auth() });
  expect(reversed.json().results).toContainEqual(expect.objectContaining({ datasetItemId: items[0]!.id, change: 'regressed' }));
  const changedScorers = await app.inject({ url: url(baseline!.id, differentScorers!.id), headers: auth() });
  expect(changedScorers.json()).toMatchObject({ sameScorers: false });
  expect(changedScorers.json().results).toContainEqual(expect.objectContaining({
    datasetItemId: items[0]!.id, change: 'not_comparable', reason: 'changed_scorers',
  }));
  expect((await app.inject({ url: pair })).statusCode).toBe(401);
  expect((await app.inject({ url: pair, headers: auth(outsiderId) })).statusCode).toBe(404);
  expect((await app.inject({ url: url(baseline!.id, foreign!.id), headers: auth() })).statusCode).toBe(404);
  expect((await app.inject({ url: url(baseline!.id, unrelated!.id), headers: auth() })).statusCode).toBe(409);
  expect((await app.inject({ url: url(baseline!.id, baseline!.id), headers: auth() })).statusCode).toBe(400);
  expect((await app.inject({ url: `${pair}&limit=101`, headers: auth() })).statusCode).toBe(400);
});
