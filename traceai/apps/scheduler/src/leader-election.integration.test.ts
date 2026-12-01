import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runLeaderElection } from './leader-election';

const ttlMs = 5_000;
const intervalMs = 1_000;

function redisClient() {
  const options = {
    lazyConnect: true,
    connectTimeout: 3_000,
    commandTimeout: 3_000,
    retryStrategy: () => null,
  };
  return process.env.REDIS_URL
    ? new Redis(process.env.REDIS_URL, options)
    : new Redis({
        ...options,
        host: process.env.REDIS_HOST ?? '127.0.0.1',
        port: Number(process.env.REDIS_PORT ?? 6379),
      });
}

let key: string;
let probe: Redis;
const candidates: { redis: Redis; shutdown: AbortController; done: Promise<void> }[] = [];

async function startCandidate() {
  const redis = redisClient();
  const shutdown = new AbortController();
  const onLeadership = vi.fn<(signal: AbortSignal) => void>();
  const onError = vi.fn();
  await redis.connect();
  const done = runLeaderElection(redis, {
    signal: shutdown.signal,
    onLeadership,
    onError,
    key,
    ttlMs,
    intervalMs,
  });
  const candidate = { redis, shutdown, done, onLeadership, onError };
  candidates.push(candidate);
  return candidate;
}

beforeEach(async () => {
  key = 'test:scheduler:' + randomUUID();
  probe = redisClient();
  await probe.connect();
});

afterEach(async () => {
  for (const candidate of candidates) candidate.shutdown.abort();
  try {
    await Promise.all(candidates.map(({ done }) => done));
    if (probe.status === 'ready') await probe.del(key);
  } finally {
    for (const candidate of candidates.splice(0)) candidate.redis.disconnect();
    probe.disconnect();
  }
}, 15000);

it('elects one leader, renews its lease, and hands off after shutdown', async () => {
  const first = await startCandidate();
  const second = await startCandidate();
  await vi.waitFor(
    () =>
      expect(first.onLeadership.mock.calls.length + second.onLeadership.mock.calls.length).toBe(1),
    { timeout: 15_000 },
  );
  const [leader, standby] = first.onLeadership.mock.calls.length
    ? [first, second]
    : [second, first];
  const token = await probe.get(key);
  expect(token).toBeTruthy();

  await delay(ttlMs + 100);
  expect(await probe.get(key)).toBe(token);
  expect(await probe.pttl(key)).toBeGreaterThan(0);
  expect(leader.onLeadership).toHaveBeenCalledTimes(1);
  expect(standby.onLeadership).not.toHaveBeenCalled();

  leader.shutdown.abort();
  await leader.done;
  expect(leader.onLeadership.mock.calls[0]?.[0].aborted).toBe(true);
  await vi.waitFor(() => expect(standby.onLeadership).toHaveBeenCalledTimes(1), {
    timeout: 15_000,
  });
  expect(await probe.get(key)).not.toBe(token);
  expect(leader.onError).not.toHaveBeenCalled();
  expect(standby.onError).not.toHaveBeenCalled();
}, 40000);

it('stops after losing its lease and does not renew or delete a replacement token', async () => {
  const leader = await startCandidate();
  await vi.waitFor(() => expect(leader.onLeadership).toHaveBeenCalledTimes(1), { timeout: 15_000 });
  const replacement = randomUUID();
  await probe.set(key, replacement, 'PX', ttlMs * 4);
  await vi.waitFor(() => expect(leader.onLeadership.mock.calls[0]?.[0].aborted).toBe(true), {
    timeout: 15_000,
  });
  leader.shutdown.abort();
  await leader.done;
  expect(await probe.get(key)).toBe(replacement);
  expect(await probe.pttl(key)).toBeGreaterThan(ttlMs);

  // The new contender waits for an abandoned lease to expire before gaining leadership.
  const standby = await startCandidate();
  await delay(intervalMs + 100);
  expect(standby.onLeadership).not.toHaveBeenCalled();
  expect(await probe.pexpire(key, 100)).toBe(1);
  await vi.waitFor(() => expect(standby.onLeadership).toHaveBeenCalledTimes(1), {
    timeout: 15_000,
  });
  expect(await probe.get(key)).not.toBe(replacement);
}, 40000);
