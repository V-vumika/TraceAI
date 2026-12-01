import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Redis } from 'ioredis';

export const schedulerLeaseKey = 'leader:scheduler';

const renewLease = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('PEXPIRE', KEYS[1], ARGV[2])
  end
  return 0
`;
const releaseLease = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`;

type ElectionOptions = {
  signal: AbortSignal;
  onLeadership: (signal: AbortSignal) => void;
  onError: (error: unknown) => void;
  key?: string;
  ttlMs?: number;
  intervalMs?: number;
};

async function pause(ms: number, signal: AbortSignal) {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

export async function runLeaderElection(
  redis: Pick<Redis, 'set' | 'eval'>,
  {
    signal,
    onLeadership,
    onError,
    key = schedulerLeaseKey,
    ttlMs = 15_000,
    intervalMs = 5_000,
  }: ElectionOptions,
): Promise<void> {
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 1 ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs <= intervalMs ||
    ttlMs > 2_147_483_647
  ) {
    throw new RangeError('The election interval must be positive and shorter than the lease TTL.');
  }

  while (!signal.aborted) {
    const token = randomUUID();
    const leadership = new AbortController();
    const active = AbortSignal.any([signal, leadership.signal]);
    let expiryTimer: NodeJS.Timeout | undefined;
    let expiresAt = performance.now() + ttlMs;
    let mayOwnLease = true;

    // Time spent waiting for Redis comes out of the local validity window.
    const watchExpiry = () => {
      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(() => leadership.abort(), Math.ceil(expiresAt - performance.now()));
    };

    try {
      mayOwnLease = (await redis.set(key, token, 'PX', ttlMs, 'NX')) === 'OK';
      if (mayOwnLease && !active.aborted && performance.now() < expiresAt) {
        watchExpiry();
        onLeadership(active);
        while (!active.aborted) {
          await pause(intervalMs, active);
          const requestStarted = performance.now();
          if (active.aborted || requestStarted >= expiresAt) break;
          const renewed = await redis.eval(renewLease, 1, key, token, ttlMs);
          if (renewed !== 1 || active.aborted || performance.now() >= expiresAt) break;
          expiresAt = requestStarted + ttlMs;
          watchExpiry();
        }
      }
    } catch (error) {
      leadership.abort();
      if (!signal.aborted) onError(error);
    } finally {
      clearTimeout(expiryTimer);
      leadership.abort();
      if (mayOwnLease) {
        // A lost SET reply can leave a lease behind. This is safe even if another token owns it.
        try {
          await redis.eval(releaseLease, 1, key, token);
        } catch (error) {
          if (!signal.aborted) onError(error);
        }
      }
    }

    await pause(intervalMs, signal);
  }
}
