import { randomUUID } from 'node:crypto';
import { auditLogs, datasets, db, evalRuns, memberships, publishGates, users, workflows, workspaces } from '@traceai/db';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { app } from './server';

const workspaceId = randomUUID();
const otherWorkspaceId = randomUUID();
const workflowId = randomUUID();
const otherWorkflowId = randomUUID();
const datasetId = randomUUID();
const otherDatasetId = randomUUID();
const ownerId = randomUUID();
const memberId = randomUUID();
const outsiderId = randomUUID();
const workspaceIds = [workspaceId, otherWorkspaceId];
const userIds = [ownerId, memberId, outsiderId];

const gatePath = (id: string = workflowId) => `/api/v1/workflows/${id}/publish-gate`;
const auth = (id = ownerId) => ({
  authorization: 'Bearer ' + app.jwt.sign({ sub: id, email: `${id}@example.test` }),
});
const config = { datasetId, scorers: [{ type: 'exact' }], rule: { type: 'absolute', min_pass_rate: 0.9 } } as const;
const putGate = (payload: Record<string, unknown>, userId = ownerId) => app.inject({
  method: 'PUT', url: gatePath(), headers: auth(userId), payload,
});

beforeAll(async () => {
  await app.ready();
  await db.transaction(async (tx) => {
    await tx.insert(users).values(userIds.map((id) => ({
      id, name: 'Gate test user', email: `${id}@example.test`, passwordHash: 'unused',
    })));
    await tx.insert(workspaces).values(workspaceIds.map((id) => ({ id, name: 'Gate test workspace' })));
    await tx.insert(memberships).values([
      { userId: ownerId, workspaceId, role: 'owner' },
      { userId: memberId, workspaceId, role: 'member' },
      { userId: outsiderId, workspaceId: otherWorkspaceId, role: 'owner' },
    ]);
    await tx.insert(workflows).values([
      { id: workflowId, workspaceId, name: 'Gate test workflow', definition: {} },
      { id: otherWorkflowId, workspaceId: otherWorkspaceId, name: 'Other workflow', definition: {} },
    ]);
    await tx.insert(datasets).values([
      { id: datasetId, workspaceId, name: 'Gate test cases' },
      { id: otherDatasetId, workspaceId: otherWorkspaceId, name: 'Other cases' },
    ]);
  });
});

afterAll(async () => {
  await app.close();
  await db.transaction(async (tx) => {
    await tx.delete(publishGates).where(inArray(publishGates.workspaceId, workspaceIds));
    await tx.delete(datasets).where(inArray(datasets.workspaceId, workspaceIds));
    await tx.delete(workflows).where(inArray(workflows.workspaceId, workspaceIds));
    await tx.delete(memberships).where(inArray(memberships.workspaceId, workspaceIds));
    await tx.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    await tx.delete(users).where(inArray(users.id, userIds));
  });
});

it('creates a single gate on concurrent requests and replaces its config without running an evaluation', async () => {
  const before = await app.inject({ url: gatePath(), headers: auth() });
  expect(before.statusCode).toBe(200);
  expect(before.json()).toEqual({ publishGate: null });

  const writes = await Promise.all([putGate(config), putGate(config)]);
  for (const response of writes) {
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ publishGate: {
      workflowId, workspaceId, datasetId, enabled: true, rule: config.rule, scorers: [{ type: 'exact', config: {} }],
    } });
  }
  expect(await db.select().from(publishGates).where(eq(publishGates.workflowId, workflowId))).toHaveLength(1);

  const replacement = {
    datasetId, scorers: [{ type: 'contains', config: { value: 'urgent' } }],
    rule: { type: 'relative', max_drop: 0.05 }, enabled: false,
  };
  const updated = await putGate(replacement);
  expect(updated.statusCode, updated.body).toBe(200);
  expect(updated.json()).toEqual({ publishGate: { workflowId, workspaceId, ...replacement } });
  const read = await app.inject({ url: gatePath(), headers: auth(memberId) });
  expect(read.headers['cache-control']).toBe('no-store');
  expect(read.json()).toEqual(updated.json());
  expect(await db.select().from(evalRuns).where(eq(evalRuns.workflowId, workflowId))).toEqual([]);
  const entries = await db.select().from(auditLogs).where(eq(auditLogs.targetId, workflowId)).orderBy(auditLogs.id);
  expect(entries).toHaveLength(2);
  expect(entries).toMatchObject([
    { action: 'publish_gate.saved', actorId: ownerId, metadata: { datasetId, enabled: true, rule: config.rule } },
    { action: 'publish_gate.saved', actorId: ownerId, metadata: { datasetId, enabled: false, rule: replacement.rule } },
  ]);
});

it('rejects invalid rules, scorer counts, and scorer settings', async () => {
  for (const invalid of [
    { ...config, rule: { type: 'absolute', min_pass_rate: -0.01 } },
    { ...config, rule: { type: 'relative', max_drop: 1.01 } },
    { ...config, rule: { type: 'relative', max_drop: 0.05, min_pass_rate: 0.9 } },
    { ...config, rule: { type: 'relative', max_drop: '0.05' } },
    { ...config, rule: { type: 'unknown' } },
    { ...config, scorers: [] },
    { ...config, scorers: Array.from({ length: 21 }, () => ({ type: 'exact' })) },
    { ...config, scorers: [{ type: 'numeric' }] },
    { ...config, scorers: [{ type: 'unknown' }] },
    { ...config, workspaceId: otherWorkspaceId },
  ]) {
    const response = await putGate(invalid);
    expect(response.statusCode, response.body).toBe(400);
    expect(response.headers['content-type']).toContain('application/problem+json');
  }
});

it('enforces workspace and owner access and protects the dataset until the gate is removed', async () => {
  expect((await app.inject({ url: gatePath() })).statusCode).toBe(401);
  expect((await app.inject({ url: gatePath('invalid'), headers: auth() })).statusCode).toBe(400);
  expect((await app.inject({ url: gatePath(otherWorkflowId), headers: auth() })).statusCode).toBe(404);
  expect((await app.inject({ url: gatePath(), headers: auth(outsiderId) })).statusCode).toBe(404);
  expect((await putGate(config, memberId)).statusCode).toBe(403);
  expect((await putGate(config, outsiderId)).statusCode).toBe(404);
  expect((await putGate({ ...config, datasetId: otherDatasetId })).statusCode).toBe(404);
  expect((await putGate({ ...config, datasetId: randomUUID() })).statusCode).toBe(404);

  const protectedDatasetId = randomUUID();
  const datasetPath = `/api/v1/datasets/${protectedDatasetId}`;
  await db.insert(datasets).values({ id: protectedDatasetId, workspaceId, name: 'Cases used by a disabled gate' });
  const saved = await putGate({ ...config, datasetId: protectedDatasetId, enabled: false });
  expect(saved.statusCode, saved.body).toBe(200);
  const blocked = await app.inject({ method: 'DELETE', url: datasetPath, headers: auth(memberId) });
  expect(blocked.statusCode, blocked.body).toBe(409);
  expect((await app.inject({ method: 'DELETE', url: gatePath(), headers: auth(memberId) })).statusCode).toBe(403);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await app.inject({ method: 'DELETE', url: gatePath(), headers: auth() })).statusCode).toBe(204);
  }
  const entries = await db.select().from(auditLogs).where(eq(auditLogs.targetId, workflowId));
  expect(entries.filter(({ action }) => action === 'publish_gate.removed')).toHaveLength(1);
  expect((await app.inject({ url: gatePath(), headers: auth() })).json()).toEqual({ publishGate: null });
  expect((await app.inject({ method: 'DELETE', url: datasetPath, headers: auth() })).statusCode).toBe(204);
});

it('keeps both references in the same workspace and removes settings with the workflow', async () => {
  const record = {
    workflowId: otherWorkflowId, workspaceId: otherWorkspaceId, datasetId: otherDatasetId,
    scorers: [{ type: 'exact', config: {} }], rule: { type: 'absolute', min_pass_rate: 1 } as const,
  };
  await expect(db.insert(publishGates).values({ ...record, workflowId })).rejects.toMatchObject({
    cause: { constraint_name: 'publish_gates_workspace_workflow_fk' },
  });
  await expect(db.insert(publishGates).values({ ...record, datasetId })).rejects.toMatchObject({
    cause: { constraint_name: 'publish_gates_workspace_dataset_fk' },
  });
  await expect(db.insert(publishGates).values({ ...record, scorers: [] })).rejects.toMatchObject({
    cause: { constraint_name: 'publish_gates_scorers_check' },
  });
  await expect(db.insert(publishGates).values({ ...record, rule: { type: 'relative', max_drop: 1.01 } })).rejects.toMatchObject({
    cause: { constraint_name: 'publish_gates_rule_check' },
  });
  await db.insert(publishGates).values(record);
  await db.delete(workflows).where(eq(workflows.id, otherWorkflowId));
  expect(await db.select().from(publishGates).where(eq(publishGates.workflowId, otherWorkflowId))).toEqual([]);
});
