import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { WebSocket } from '@fastify/websocket';
import { client, db, memberships, users, workflowRuns, workflows, workspaces } from '@traceai/db';
import { createRunEventPublisher, runEventChannel, stepRedisConnection } from '@traceai/engine';
import { eq, inArray } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { app } from './server';

const path = '/api/v1/runs/live';
const protocol = 'traceai.run-events.v1';
const workspaceId = randomUUID();
const otherWorkspaceId = randomUUID();
const workflowId = randomUUID();
const runId = randomUUID();
const ownerId = randomUUID();
const memberId = randomUUID();
const outsiderId = randomUUID();
const userIds = [ownerId, memberId, outsiderId];
const sockets = new Set<WebSocket>();
let browserSocket: InstanceType<typeof globalThis.WebSocket> | undefined;
const publisher = createRunEventPublisher(process.env);
const connection = stepRedisConnection(process.env);
const redis = connection.url ? new Redis(connection.url) : new Redis(connection);
const channel = runEventChannel(runId);

const token = (id = ownerId, expiresIn = '60s') =>
  app.jwt.sign({ sub: id, email: `${id}@example.test` }, { expiresIn });

async function connect(headers: Record<string, string>) {
  const socket = await app.injectWS(path, { headers });
  const messages: unknown[] = [];
  sockets.add(socket);
  socket.on('message', (data) => messages.push(JSON.parse(data.toString()) as unknown));
  return { socket, messages };
}

function command(
  socket: { send(message: string): void },
  type: 'subscribe' | 'unsubscribe',
  id: string = runId,
) {
  socket.send(JSON.stringify({ type, runId: id }));
}

beforeAll(async () => {
  await app.ready();
  await db.transaction(async (tx) => {
    await tx.insert(users).values(
      userIds.map((id) => ({
        id,
        email: `${id}@example.test`,
        name: 'Run gateway test',
        passwordHash: 'DISABLED_DEMO_ACCOUNT',
      })),
    );
    await tx.insert(workspaces).values([
      { id: workspaceId, name: 'Run gateway test' },
      { id: otherWorkspaceId, name: 'Other gateway workspace' },
    ]);
    await tx.insert(memberships).values([
      { workspaceId, userId: ownerId, role: 'owner' },
      { workspaceId, userId: memberId, role: 'member' },
      { workspaceId: otherWorkspaceId, userId: outsiderId, role: 'owner' },
    ]);
    await tx
      .insert(workflows)
      .values({ id: workflowId, workspaceId, name: 'Run gateway test', definition: {} });
    await tx.insert(workflowRuns).values({ id: runId, workflowId, status: 'running' });
  });
}, 60_000);

afterEach(() => {
  browserSocket?.close();
  browserSocket = undefined;
  for (const socket of sockets) socket.terminate();
  sockets.clear();
});

afterAll(async () => {
  publisher.close();
  redis.disconnect();
  try {
    await app.close();
    await db.transaction(async (tx) => {
      await tx.delete(workflowRuns).where(eq(workflowRuns.id, runId));
      await tx.delete(workflows).where(eq(workflows.id, workflowId));
      await tx
        .delete(memberships)
        .where(inArray(memberships.workspaceId, [workspaceId, otherWorkspaceId]));
      await tx.delete(workspaces).where(inArray(workspaces.id, [workspaceId, otherWorkspaceId]));
      await tx.delete(users).where(inArray(users.id, userIds));
    });
  } finally {
    await client.end();
  }
}, 60_000);

it('rejects missing, invalid, expired, and wrong-origin handshake credentials', async () => {
  const expiredClaims = { sub: ownerId, email: `${ownerId}@example.test`, exp: 1 };
  const expired = app.jwt.sign(expiredClaims);
  const refreshClaims = { sub: ownerId, email: `${ownerId}@example.test`, type: 'refresh' };
  const refresh = app.jwt.sign(refreshClaims, { expiresIn: '60s' });
  for (const headers of [
    {},
    { authorization: 'Bearer invalid' },
    { authorization: `Bearer ${expired}` },
    { authorization: `Bearer ${refresh}` },
  ]) {
    await expect(app.injectWS(path, { headers })).rejects.toThrow(/401/);
  }
  await expect(
    app.injectWS(path, {
      headers: { authorization: `Bearer ${token()}`, origin: 'https://other.example' },
    }),
  ).rejects.toThrow(/403/);
});

it('closes a connected socket when its access token expires', async () => {
  const { socket } = await connect({ authorization: `Bearer ${token(ownerId, '3s')}` });
  const [code] = await once(socket, 'close', { signal: AbortSignal.timeout(7_000) });
  expect(code).toBe(1008);
});

it('returns the same response for an inaccessible run and a missing run', async () => {
  const { socket, messages } = await connect({ authorization: `Bearer ${token(outsiderId)}` });
  for (const id of [runId, randomUUID()]) {
    command(socket, 'subscribe', id);
    await vi.waitFor(
      () => expect(messages.at(-1)).toEqual({ type: 'error', code: 'run_not_found', runId: id }),
      { timeout: 5_000 },
    );
  }
  expect(await redis.pubsub('NUMSUB', channel)).toEqual([channel, 0]);
});

it('shares one Redis subscription across authorized sockets and releases it after the last watcher', async () => {
  const owner = await connect({ authorization: `Bearer ${token()}` });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  browserSocket = new globalThis.WebSocket(`${address.replace('http:', 'ws:')}${path}`, [
    protocol,
    `bearer.${token(memberId)}`,
  ]);
  const member = { socket: browserSocket, messages: [] as unknown[] };
  member.socket.addEventListener('message', ({ data }) =>
    member.messages.push(JSON.parse(String(data)) as unknown),
  );
  await vi.waitFor(() => expect(member.socket.readyState).toBe(member.socket.OPEN), {
    timeout: 5_000,
  });
  expect(member.socket.protocol).toBe(protocol);
  for (const { socket, messages } of [owner, member]) {
    command(socket, 'subscribe', runId.toUpperCase());
    await vi.waitFor(() => expect(messages).toEqual([{ type: 'subscribed', runId }]), {
      timeout: 5_000,
    });
  }
  expect(await redis.pubsub('NUMSUB', channel)).toEqual([channel, 1]);

  const stepEvent = {
    type: 'step.updated',
    runId,
    stepId: randomUUID(),
    nodeId: 'merge',
    status: 'succeeded',
    iteration: 0,
    attempt: 1,
    durationMs: 18,
  };
  await publisher.publish([{ ...stepEvent, runId: randomUUID() }]);
  await redis.publish(channel, JSON.stringify({ ...stepEvent, runId: randomUUID() }));
  await redis.publish(channel, JSON.stringify({ ...stepEvent, output: 'private output' }));
  for (const { messages } of [owner, member]) {
    await vi.waitFor(() => expect(messages.slice(1)).toEqual([stepEvent]), { timeout: 5_000 });
  }

  command(owner.socket, 'unsubscribe');
  await vi.waitFor(() => expect(owner.messages.at(-1)).toEqual({ type: 'unsubscribed', runId }));
  const completed = {
    type: 'run.updated',
    runId,
    status: 'succeeded',
    finishedAt: new Date().toISOString(),
  };
  await publisher.publish([completed]);
  await vi.waitFor(() => expect(member.messages.at(-1)).toEqual(completed), { timeout: 5_000 });
  expect(owner.messages).toHaveLength(3);
  member.socket.close();
  await vi.waitFor(
    async () => expect(await redis.pubsub('NUMSUB', channel)).toEqual([channel, 0]),
    { timeout: 5_000 },
  );
});
