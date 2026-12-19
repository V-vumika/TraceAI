import { randomUUID } from 'node:crypto';
import { datasetItems, datasets, db, memberships, users, workflows, workspaces } from '@traceai/db';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { app } from './server';

const workspaceId = randomUUID();
const otherWorkspaceId = randomUUID();
const workflowId = randomUUID();
const otherWorkflowId = randomUUID();
const ownerId = randomUUID();
const memberId = randomUUID();
const outsiderId = randomUUID();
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
  });
});

afterAll(async () => {
  await app.close();
  await db.transaction(async (tx) => {
    await tx.delete(datasets).where(inArray(datasets.workspaceId, workspaceIds));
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
