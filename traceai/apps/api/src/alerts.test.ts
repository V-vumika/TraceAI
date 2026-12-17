import { randomUUID } from 'node:crypto';
import { alertEvents, alertRules, credentials, db, memberships, users, workflows, workspaces } from '@traceai/db';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from './server';

const workspaceId = randomUUID();
const otherWorkspaceId = randomUUID();
const workflowId = randomUUID();
const otherWorkflowId = randomUUID();
const slackCredentialId = randomUUID();
const foreignCredentialId = randomUUID();
const ownerId = randomUUID();
const memberId = randomUUID();
const outsiderId = randomUUID();
const workspaceIds = [workspaceId, otherWorkspaceId];
const userIds = [ownerId, memberId, outsiderId];

const rulesPath = `/api/v1/workspaces/${workspaceId}/alert-rules`;
const eventsPath = `/api/v1/workspaces/${workspaceId}/alert-events`;
const rulePath = (id: string) => `/api/v1/alert-rules/${id}`;
const auth = (id = ownerId) => ({
  authorization: 'Bearer ' + app.jwt.sign({ sub: id, email: `${id}@example.test` }),
});
const sample = {
  name: 'Workflow error rate', workflowId, metric: 'error_rate', operator: '>',
  threshold: 0.1, windowMinutes: 15, cooldownMinutes: 10,
};

beforeAll(async () => {
  await app.ready();
  await db.transaction(async (tx) => {
    await tx.insert(users).values(userIds.map((id) => ({
      id, name: 'Alert test', email: `${id}@example.test`, passwordHash: 'DISABLED_DEMO_ACCOUNT',
    })));
    await tx.insert(workspaces).values(workspaceIds.map((id) => ({ id, name: 'Alert workspace' })));
    await tx.insert(memberships).values([
      { userId: ownerId, workspaceId, role: 'owner' },
      { userId: memberId, workspaceId, role: 'member' },
      { userId: outsiderId, workspaceId: otherWorkspaceId, role: 'owner' },
    ]);
    await tx.insert(workflows).values([
      { id: workflowId, workspaceId, name: 'Local workflow', definition: {} },
      { id: otherWorkflowId, workspaceId: otherWorkspaceId, name: 'Other workflow', definition: {} },
    ]);
    const encrypted = {
      ciphertext: Buffer.alloc(1), iv: Buffer.alloc(12), authTag: Buffer.alloc(16),
      encryptedDek: Buffer.alloc(32), keyVersion: 1, name: 'Alert credential', type: 'slack',
    };
    await tx.insert(credentials).values([
      { ...encrypted, id: slackCredentialId, workspaceId, createdBy: ownerId },
      { ...encrypted, id: foreignCredentialId, workspaceId: otherWorkspaceId, createdBy: outsiderId },
    ]);
  });
});

afterAll(async () => {
  await app.close();
  await db.transaction(async (tx) => {
    await tx.delete(alertRules).where(inArray(alertRules.workspaceId, workspaceIds));
    await tx.delete(workflows).where(inArray(workflows.id, [workflowId, otherWorkflowId]));
    await tx.delete(credentials).where(inArray(credentials.id, [slackCredentialId, foreignCredentialId]));
    await tx.delete(memberships).where(inArray(memberships.workspaceId, workspaceIds));
    await tx.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    await tx.delete(users).where(inArray(users.id, userIds));
  });
});

async function createRule(payload: Record<string, unknown> = sample) {
  const response = await app.inject({ method: 'POST', url: rulesPath, headers: auth(), payload });
  expect(response.statusCode).toBe(201);
  return response.json<{ alertRule: { id: string } }>().alertRule;
}

describe('alert rules and event history', () => {
  it('lets an owner create, edit and delete a rule and members read it', async () => {
    const channels = [{ type: 'slack', webhookCredentialId: slackCredentialId }];
    const created = await createRule({ ...sample, channels });
    expect(created).toMatchObject({ ...sample, threshold: '0.1', workspaceId, state: 'ok', enabled: true, channels });
    const list = await app.inject({ url: rulesPath, headers: auth(memberId) });
    expect(list.statusCode).toBe(200);
    expect(list.json().alertRules).toContainEqual(created);
    const read = await app.inject({ url: rulePath(created.id), headers: auth(memberId) });
    expect(read.json()).toEqual({ alertRule: created });

    const patch = await app.inject({
      method: 'PATCH', url: rulePath(created.id), headers: auth(),
      payload: { name: '  Workspace error rate  ', workflowId: null, enabled: false },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().alertRule).toMatchObject({
      id: created.id, name: 'Workspace error rate', workflowId: null, enabled: false, threshold: '0.1', channels,
    });

    const [event] = await db.insert(alertEvents).values({
      ruleId: created.id, status: 'firing', value: '0.2',
    }).returning({ id: alertEvents.id });
    const removed = await app.inject({ method: 'DELETE', url: rulePath(created.id), headers: auth() });
    expect(removed.statusCode).toBe(204);
    expect(await db.select().from(alertEvents).where(eq(alertEvents.id, event!.id))).toEqual([]);
    expect((await app.inject({ url: rulePath(created.id), headers: auth() })).statusCode).toBe(404);
  });

  it('requires authentication, restricts writes to owners and hides other workspaces', async () => {
    const rule = await createRule();
    expect((await app.inject({ url: rulesPath })).statusCode).toBe(401);
    expect((await app.inject({ url: rulesPath, headers: auth(outsiderId) })).statusCode).toBe(404);
    expect((await app.inject({ url: eventsPath, headers: auth(outsiderId) })).statusCode).toBe(404);
    expect((await app.inject({ url: rulePath(rule.id), headers: auth(outsiderId) })).statusCode).toBe(404);
    const responses = await Promise.all([
      app.inject({ method: 'POST', url: rulesPath, headers: auth(memberId), payload: sample }),
      app.inject({ method: 'PATCH', url: rulePath(rule.id), headers: auth(memberId), payload: { enabled: false } }),
      app.inject({ method: 'DELETE', url: rulePath(rule.id), headers: auth(memberId) }),
      app.inject({ method: 'PATCH', url: rulePath(rule.id), headers: auth(outsiderId), payload: { enabled: false } }),
    ]);
    expect(responses.map((response) => response.statusCode)).toEqual([403, 403, 403, 404]);
    expect(responses[0]?.headers['content-type']).toContain('application/problem+json');
  });

  it('rejects invalid rules and bindings to another workspace', async () => {
    for (const payload of [
      { ...sample, windowMinutes: 0 },
      { ...sample, metric: 'invalid' },
      { ...sample, threshold: 1.1 },
      { ...sample, state: 'firing' },
      { ...sample, channels: [{ type: 'slack', webhookCredentialId: foreignCredentialId }] },
      { ...sample, channels: [{ type: 'webhook', webhookCredentialId: slackCredentialId }] },
    ]) {
      const response = await app.inject({ method: 'POST', url: rulesPath, headers: auth(), payload });
      expect(response.statusCode).toBe(400);
    }
    const foreignWorkflow = await app.inject({
      method: 'POST', url: rulesPath, headers: auth(), payload: { ...sample, workflowId: otherWorkflowId },
    });
    expect(foreignWorkflow.statusCode).toBe(404);

    const rule = await createRule({ ...sample, metric: 'failed_runs', threshold: 2 });
    const patch = (payload: object) => app.inject({
      method: 'PATCH', url: rulePath(rule.id), headers: auth(), payload,
    });
    expect((await patch({})).statusCode).toBe(400);
    expect((await patch({ metric: 'error_rate' })).statusCode).toBe(400);
    expect((await patch({ workflowId: otherWorkflowId })).statusCode).toBe(404);
    expect((await patch({ metric: 'error_rate', threshold: 0.5 })).statusCode).toBe(200);
  });

  it('lists only workspace event history in order and supports paging and rule filtering', async () => {
    const rule = await createRule();
    const [foreignRule] = await db.insert(alertRules).values({
      workspaceId: otherWorkspaceId, name: sample.name, metric: 'error_rate', operator: '>',
      threshold: '0.1', windowMinutes: 15,
    }).returning({ id: alertRules.id });
    const firedAt = new Date('2026-01-01T00:00:00.000Z');
    const resolvedAt = new Date('2026-01-01T00:01:00.000Z');
    const [older, newer] = await db.insert(alertEvents).values([
      { ruleId: rule.id, status: 'resolved', value: '0.2', firedAt, resolvedAt },
      { ruleId: rule.id, status: 'firing', value: '0.3', firedAt: resolvedAt },
      { ruleId: foreignRule!.id, status: 'firing', value: '0.3', firedAt: resolvedAt },
    ]).returning();
    const list = (query: string) => app.inject({ url: `${eventsPath}${query}`, headers: auth(memberId) });
    const firstPage = await list(`?ruleId=${rule.id}&limit=1`);
    expect(firstPage.statusCode).toBe(200);
    expect(firstPage.json().alertEvents).toMatchObject([{ id: newer!.id, status: 'firing', value: '0.3' }]);
    const secondPage = await list(`?ruleId=${rule.id}&limit=1&offset=1`);
    expect(secondPage.json().alertEvents).toMatchObject([{ id: older!.id, status: 'resolved', resolvedAt: resolvedAt.toISOString() }]);
    expect((await list(`?ruleId=${foreignRule!.id}`)).json()).toEqual({ alertEvents: [] });
    expect((await list('?limit=101')).statusCode).toBe(400);
    await expect(db.insert(alertEvents).values({
      ruleId: rule.id, status: 'resolved', value: '0.1',
    })).rejects.toThrow();
  });
});
