import { randomUUID } from 'node:crypto';
import { apiKeys, db, memberships, users, workspaces } from '@traceai/db';
import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { app } from './server';

const ownerId = randomUUID();
const memberId = randomUUID();
const outsiderId = randomUUID();
const userIds = [ownerId, memberId, outsiderId];
const workspaceIds: string[] = [];
let workspaceId: string;
let otherWorkspaceId: string;

const auth = (id: string = ownerId) => ({ authorization: `Bearer ${app.jwt.sign({ sub: id, email: `${id}@example.test` })}` });
const path = (id = workspaceId) => `/api/v1/workspaces/${id}/audit-logs`;
const newKey = () => app.inject({
  method: 'POST', url: `/api/v1/workspaces/${workspaceId}/api-keys`, headers: auth(), payload: { name: 'Audit fixture key' },
});

async function createWorkspace(userId: string) {
  const response = await app.inject({ method: 'POST', url: '/workspaces', headers: auth(userId), payload: { name: 'Audit test' } });
  expect(response.statusCode, response.body).toBe(201);
  const { workspace } = response.json<{ workspace: { id: string } }>();
  workspaceIds.push(workspace.id);
  return workspace.id;
}

beforeAll(async () => {
  await app.ready();
  await db.insert(users).values(userIds.map((id) => ({ id, name: 'Audit test', email: `${id}@example.test`, passwordHash: 'unused' })));
  workspaceId = await createWorkspace(ownerId);
  otherWorkspaceId = await createWorkspace(outsiderId);
  await db.insert(memberships).values({ workspaceId, userId: memberId, role: 'member' });
});

afterAll(async () => {
  await app.close();
  await db.transaction(async (tx) => {
    if (workspaceIds.length) {
      await tx.delete(apiKeys).where(inArray(apiKeys.workspaceId, workspaceIds));
      await tx.delete(memberships).where(inArray(memberships.workspaceId, workspaceIds));
      await tx.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    }
    await tx.delete(users).where(inArray(users.id, userIds));
  });
});

it('logs the first workspace membership and only exposes entries to workspace owners', async () => {
  const own = await app.inject({ url: path(), headers: auth() });
  expect(own.statusCode, own.body).toBe(200);
  expect(own.headers['cache-control']).toBe('no-store');
  expect(own.json()).toMatchObject({ entries: [
    { id: expect.stringMatching(/^\d+$/), workspaceId, actorId: ownerId, targetType: 'membership',
      action: 'membership.created', metadata: { userId: ownerId, role: 'owner' } },
  ], nextCursor: null });
  expect((await app.inject({ url: path() })).statusCode).toBe(401);
  expect((await app.inject({ url: path(), headers: auth(memberId) })).statusCode).toBe(403);
  expect((await app.inject({ url: path(otherWorkspaceId), headers: auth() })).statusCode).toBe(404);
  expect((await app.inject({ url: path(), headers: auth(outsiderId) })).statusCode).toBe(404);
});

it('records API key creation and revocation without exposing keys or duplicating a revoke', async () => {
  const created = await newKey();
  expect(created.statusCode, created.body).toBe(201);
  const { apiKey, key } = created.json<{ apiKey: { id: string }; key: string }>();
  const revoke = () => app.inject({ method: 'DELETE', url: `/api/v1/api-keys/${apiKey.id}`, headers: auth() });
  expect((await revoke()).statusCode).toBe(204);
  expect((await revoke()).statusCode).toBe(404);

  const log = await app.inject({ url: path(), headers: auth() });
  expect(log.statusCode, log.body).toBe(200);
  expect(log.body).not.toContain(key);
  const target = { workspaceId, actorId: ownerId, targetId: apiKey.id, targetType: 'api_key', metadata: {} };
  expect(log.json().entries.slice(0, 2)).toMatchObject([
    { ...target, action: 'api_key.revoked' }, { ...target, action: 'api_key.created' },
  ]);
  expect(log.json().entries.filter((entry: { targetId: string }) => entry.targetId === apiKey.id)).toHaveLength(2);
});

it('pages older entries by string ID even when a new entry is added between requests', async () => {
  const firstKey = await newKey();
  expect(firstKey.statusCode, firstKey.body).toBe(201);
  const first = await app.inject({ url: `${path()}?limit=1`, headers: auth() });
  expect(first.statusCode, first.body).toBe(200);
  const { entries: [latest], nextCursor } = first.json();
  expect(latest.targetId).toBe(firstKey.json().apiKey.id);
  expect(nextCursor).toBe(latest.id);
  const added = await newKey();
  expect(added.statusCode, added.body).toBe(201);
  const older = await app.inject({ url: `${path()}?before=${nextCursor}`, headers: auth() });
  expect(older.statusCode, older.body).toBe(200);
  const entries = older.json().entries as { id: string; workspaceId: string; targetId: string }[];
  expect(entries.length).toBeGreaterThan(0);
  expect(entries.every((entry) => entry.workspaceId === workspaceId && BigInt(entry.id) < BigInt(nextCursor))).toBe(true);
  expect(entries.map(({ targetId }) => targetId)).not.toContain(added.json().apiKey.id);
  expect(older.json().nextCursor).toBeNull();
  for (const query of ['limit=101', 'before=0', 'before=9223372036854775808', 'before=unknown']) {
    expect((await app.inject({ url: `${path()}?${query}`, headers: auth() })).statusCode).toBe(400);
  }
});
