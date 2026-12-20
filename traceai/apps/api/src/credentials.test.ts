import { randomBytes, randomUUID } from 'node:crypto';
import { createLocalCredentialKeyring, decryptCredential } from '@traceai/crypto';
import { auditLogs, credentials, db, memberships, users, workspaces } from '@traceai/db';
import { eq, inArray } from 'drizzle-orm';
import fastifyJwt from '@fastify/jwt';
import Fastify from 'fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { credentialRoutes } from './credentials';

const workspaceId = randomUUID();
const ownerId = randomUUID();
const memberId = randomUUID();
const outsiderId = randomUUID();
const userIds = [ownerId, memberId, outsiderId];
const path = `/api/v1/workspaces/${workspaceId}/credentials`;
const masterKey = randomBytes(32);
const sample = { name: 'Provider token', type: 'openai', value: 'example-secret-token' };
const metadataKeys = ['createdAt', 'createdBy', 'id', 'name', 'type', 'updatedAt', 'workspaceId'];
let app: typeof import('./server').app;

const email = (id: string) => `${id}@example.test`;
const auth = (id = ownerId) => ({
  authorization: 'Bearer ' + app.jwt.sign({ sub: id, email: email(id) }),
});
const detailPath = (id: string) => `/api/v1/credentials/${id}`;

async function readStored(id: string) {
  const row = await db.query.credentials.findFirst({ where: eq(credentials.id, id) });
  if (!row) throw new Error('Credential was not stored.');
  return row;
}

async function expectValue(row: Awaited<ReturnType<typeof readStored>>, expected: string) {
  const plaintext = await decryptCredential(
    row,
    { workspaceId: row.workspaceId, credentialId: row.id },
    createLocalCredentialKeyring(1, new Map([[1, masterKey]])),
  );
  try {
    expect(plaintext.toString('utf8')).toBe(expected);
  } finally {
    plaintext.fill(0);
  }
}

beforeAll(async () => {
  vi.stubEnv('MASTER_KEY', masterKey.toString('base64'));
  ({ app } = await import('./server'));
  await app.ready();
  await db.transaction(async (tx) => {
    await tx.insert(users).values(
      userIds.map((id) => ({
        id,
        name: 'Credential test',
        email: email(id),
        passwordHash: 'DISABLED_DEMO_ACCOUNT',
      })),
    );
    await tx.insert(workspaces).values({ id: workspaceId, name: 'Credential workspace' });
    await tx.insert(memberships).values([
      { userId: ownerId, workspaceId, role: 'owner' },
      { userId: memberId, workspaceId, role: 'member' },
    ]);
  });
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  masterKey.fill(0);
  await app?.close();
  await db.transaction(async (tx) => {
    await tx.delete(credentials).where(eq(credentials.workspaceId, workspaceId));
    await tx.delete(memberships).where(eq(memberships.workspaceId, workspaceId));
    await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await tx.delete(users).where(inArray(users.id, userIds));
  });
}, 60_000);

it('creates, reads, renames, replaces, and deletes credentials using metadata-only responses', async () => {
  const create = await app.inject({ method: 'POST', url: path, headers: auth(), payload: sample });
  expect(create.statusCode).toBe(201);
  const { credential } = create.json<{ credential: { id: string } }>();
  expect(Object.keys(credential).sort()).toEqual(metadataKeys);
  expect(credential).toMatchObject({
    name: sample.name,
    type: sample.type,
    workspaceId,
    createdBy: ownerId,
  });
  const { id } = credential;
  const original = await readStored(id);
  expect(original).toMatchObject({
    ciphertext: expect.any(Buffer),
    iv: expect.any(Buffer),
    authTag: expect.any(Buffer),
    encryptedDek: expect.any(Buffer),
    keyVersion: 1,
  });
  expect(original.ciphertext.equals(Buffer.from(sample.value))).toBe(false);
  await expectValue(original, sample.value);

  const list = await app.inject({ method: 'GET', url: path, headers: auth(memberId) });
  expect(list.statusCode).toBe(200);
  expect(list.json()).toEqual({ credentials: expect.arrayContaining([credential]) });
  const read = await app.inject({ method: 'GET', url: detailPath(id), headers: auth(memberId) });
  expect(read.statusCode).toBe(200);
  expect(read.json()).toEqual({ credential });

  const rename = await app.inject({
    method: 'PATCH',
    url: detailPath(id),
    headers: auth(),
    payload: { name: 'Renamed token' },
  });
  expect(rename.statusCode).toBe(200);
  expect(Object.keys(rename.json().credential).sort()).toEqual(metadataKeys);
  expect(rename.json().credential.name).toBe('Renamed token');
  expect(await readStored(id)).toMatchObject({
    ciphertext: original.ciphertext,
    iv: original.iv,
    authTag: original.authTag,
    encryptedDek: original.encryptedDek,
  });

  const replacement = '  replacement-secret  ';
  const replace = await app.inject({
    method: 'PATCH',
    url: detailPath(id),
    headers: auth(),
    payload: { value: replacement },
  });
  expect(replace.statusCode).toBe(200);
  expect(Object.keys(replace.json().credential).sort()).toEqual(metadataKeys);
  const rotated = await readStored(id);
  expect(rotated.encryptedDek).not.toEqual(original.encryptedDek);
  await expectValue(rotated, replacement);

  const remove = await app.inject({ method: 'DELETE', url: detailPath(id), headers: auth() });
  expect(remove.statusCode).toBe(204);
  expect(remove.body).toBe('');
  expect(await db.query.credentials.findFirst({ where: eq(credentials.id, id) })).toBeUndefined();
  expect(
    (await app.inject({ method: 'GET', url: detailPath(id), headers: auth() })).statusCode,
  ).toBe(404);

  const entries = await db.select().from(auditLogs).where(eq(auditLogs.targetId, id)).orderBy(auditLogs.id);
  expect(entries).toHaveLength(4);
  expect(entries.every((entry) => entry.workspaceId === workspaceId && entry.actorId === ownerId && entry.targetType === 'credential')).toBe(true);
  expect(entries.map(({ action, metadata }) => ({ action, metadata }))).toEqual([
    { action: 'credential.created', metadata: {} },
    { action: 'credential.updated', metadata: { nameSupplied: true, valueReplaced: false } },
    { action: 'credential.updated', metadata: { nameSupplied: false, valueReplaced: true } },
    { action: 'credential.deleted', metadata: {} },
  ]);
}, 30_000);

it('checks ownership and workspace membership on every route', async () => {
  const create = await app.inject({ method: 'POST', url: path, headers: auth(), payload: sample });
  expect(create.statusCode).toBe(201);
  const { id } = create.json().credential;
  expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401);
  expect(
    (await app.inject({ method: 'GET', url: path, headers: auth(outsiderId) })).statusCode,
  ).toBe(404);
  for (const [user, expected] of [
    [memberId, 403],
    [outsiderId, 404],
  ] as const) {
    expect(
      (await app.inject({ method: 'POST', url: path, headers: auth(user), payload: sample }))
        .statusCode,
    ).toBe(expected);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: detailPath(id),
          headers: auth(user),
          payload: { value: 'rejected' },
        })
      ).statusCode,
    ).toBe(expected);
    expect(
      (await app.inject({ method: 'DELETE', url: detailPath(id), headers: auth(user) })).statusCode,
    ).toBe(expected);
  }
  expect(
    (await app.inject({ method: 'GET', url: detailPath(id), headers: auth(outsiderId) }))
      .statusCode,
  ).toBe(404);
  await expectValue(await readStored(id), sample.value);
}, 30_000);

it('returns generic validation and parser errors without echoing credential values', async () => {
  const malformed = await app.inject({
    method: 'POST',
    url: path,
    headers: { ...auth(), 'content-type': 'application/json' },
    payload: '{"value":"example-secret-token"',
  });
  const invalid = await app.inject({
    method: 'POST',
    url: path,
    headers: auth(),
    payload: { ...sample, type: 'Invalid Type' },
  });
  for (const result of [malformed, invalid]) {
    expect(result.statusCode).toBe(400);
    expect(result.headers['content-type']).toContain('application/problem+json');
    expect(result.body).not.toContain(sample.value);
  }
}, 30_000);

it('returns 503 without storing a secret when the master key is unavailable', async () => {
  const withoutKey = Fastify();
  withoutKey.register(fastifyJwt, { secret: randomBytes(32).toString('base64') });
  withoutKey.register(credentialRoutes, {
    masterKey: undefined,
    requireWorkspaceRole: async () => ({ role: 'owner' }),
    problem: (status, detail) => ({ status, detail }),
  });
  try {
    await withoutKey.ready();
    const token = withoutKey.jwt.sign({ sub: ownerId, email: email(ownerId) });
    const name = 'Unavailable key fixture';
    const response = await withoutKey.inject({
      method: 'POST',
      url: path,
      headers: { authorization: 'Bearer ' + token },
      payload: { ...sample, name },
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain(sample.value);
    expect(
      await db.query.credentials.findFirst({ where: eq(credentials.name, name) }),
    ).toBeUndefined();
  } finally {
    await withoutKey.close();
  }
}, 30_000);
