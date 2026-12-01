import { Redis } from 'ioredis';
import { afterEach, expect, it, vi } from 'vitest';
import { runLeaderElection, schedulerLeaseKey } from './leader-election';

afterEach(() => {
  vi.restoreAllMocks();
});

it('releases only its own token if the acquisition reply is lost', async () => {
  const redis = new Redis({ lazyConnect: true });
  const shutdown = new AbortController();
  const error = new Error('Lost SET reply');
  const set = vi.spyOn(redis, 'set').mockRejectedValue(error);
  const evalScript = vi.spyOn(redis, 'eval').mockResolvedValue(0);
  const onLeadership = vi.fn();
  const onError = vi.fn(() => shutdown.abort());
  try {
    await runLeaderElection(redis, { signal: shutdown.signal, onLeadership, onError });
    const token = set.mock.calls[0]?.[1];
    expect(set).toHaveBeenCalledExactlyOnceWith(
      schedulerLeaseKey,
      expect.any(String),
      'PX',
      15_000,
      'NX',
    );
    expect(onLeadership).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(evalScript).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("redis.call('DEL'"),
      1,
      schedulerLeaseKey,
      token,
    );
  } finally {
    redis.disconnect();
  }
});

it('does not announce leadership after a late acquisition reply', async () => {
  const redis = new Redis({ lazyConnect: true });
  const shutdown = new AbortController();
  const onLeadership = vi.fn();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  vi.spyOn(redis, 'set').mockImplementation(async () => {
    clock.mockReturnValue(15_000);
    return 'OK';
  });
  const release = vi.spyOn(redis, 'eval').mockImplementation(async () => {
    shutdown.abort();
    return 1;
  });
  try {
    await runLeaderElection(redis, { signal: shutdown.signal, onLeadership, onError: vi.fn() });
    expect(onLeadership).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    redis.disconnect();
  }
});

it('aborts leadership at the local deadline even while a renewal is in flight', async () => {
  const redis = new Redis({ lazyConnect: true });
  const shutdown = new AbortController();
  const onLeadership = vi.fn<(signal: AbortSignal) => void>();
  const onError = vi.fn();
  let acknowledge: (result: number) => void = () => undefined;
  const renewal = new Promise<number>((resolve) => {
    acknowledge = resolve;
  });
  vi.spyOn(redis, 'set').mockResolvedValue('OK');
  const evalScript = vi
    .spyOn(redis, 'eval')
    .mockImplementationOnce(() => renewal)
    .mockResolvedValue(1);
  const done = runLeaderElection(redis, {
    signal: shutdown.signal,
    onLeadership,
    onError,
    ttlMs: 1_000,
    intervalMs: 20,
  });
  try {
    await vi.waitFor(() => expect(evalScript).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(evalScript.mock.calls[0]?.[0]).toContain("redis.call('PEXPIRE'");
    const signal = onLeadership.mock.calls[0]?.[0];
    expect(signal).toBeInstanceOf(AbortSignal);
    await vi.waitFor(() => expect(signal?.aborted).toBe(true), { timeout: 5_000 });
  } finally {
    shutdown.abort();
    acknowledge(1);
    await done;
    redis.disconnect();
  }
  expect(onLeadership).toHaveBeenCalledTimes(1);
  expect(evalScript).toHaveBeenCalledTimes(2);
  expect(evalScript.mock.calls[1]?.[0]).toContain("redis.call('DEL'");
  expect(onError).not.toHaveBeenCalled();
}, 12000);
