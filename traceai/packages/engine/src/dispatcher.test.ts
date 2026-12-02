import { describe, expect, it, vi } from 'vitest';
import { StepDispatcher, stepIdempotencyKey, stepJobId, type StepJob } from './dispatcher';

const queue = vi.hoisted(() => ({ addBulk: vi.fn(), close: vi.fn() }));
vi.mock('bullmq', () => ({
  Queue: class {
    addBulk = queue.addBulk;
    close = queue.close;
  },
}));

const job = { runId: 'run-a', nodeId: 'node:b%3A', iteration: 0, attempt: 1 };

describe('step dispatch', () => {
  it('encodes the logical ID without collisions between node IDs, iterations or attempts', () => {
    const id = stepJobId(job);
    expect(decodeURIComponent(id)).toBe('run-a:node:b%3A:0:1');
    expect(id).not.toContain(':');
    expect(
      new Set([
        id,
        stepJobId({ ...job, nodeId: 'node%3Ab%3A' }),
        stepJobId({ ...job, iteration: 1 }),
        stepJobId({ ...job, attempt: 2 }),
      ]).size,
    ).toBe(4);
  });

  it('skips an empty batch and retries an uncertain delivery with the same IDs', async () => {
    const dispatcher = new StepDispatcher({ connection: {} });
    queue.addBulk
      .mockReset()
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce([]);
    await dispatcher.enqueue([]);
    expect(queue.addBulk).not.toHaveBeenCalled();
    await dispatcher.enqueue([job]);
    expect(queue.addBulk).toHaveBeenCalledTimes(2);
    expect(queue.addBulk.mock.calls[0]).toEqual(queue.addBulk.mock.calls[1]);
    expect(queue.addBulk).toHaveBeenCalledWith([
      { name: 'step', data: job, opts: { jobId: stepJobId(job) } },
    ]);
    await dispatcher.close();
  });

  it('surfaces a persistent failure after two delivery attempts', async () => {
    const dispatcher = new StepDispatcher({ connection: {} });
    queue.addBulk.mockReset().mockRejectedValue(new Error('Redis unavailable'));
    await expect(dispatcher.enqueue([job])).rejects.toThrow('Redis unavailable');
    expect(queue.addBulk).toHaveBeenCalledTimes(2);
    await dispatcher.close();
  });

  it('publishes a retry with a distinct ID and the remaining time before its saved deadline', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const dispatcher = new StepDispatcher({ connection: {} });
    queue.addBulk.mockReset().mockResolvedValue([]);
    try {
      const next = { ...job, attempt: 2 };
      const retryAt = new Date(5_000);
      await dispatcher.enqueue([{ ...next, retryAt }]);
      expect(queue.addBulk).toHaveBeenLastCalledWith([
        {
          name: 'step',
          data: next,
          opts: { jobId: stepJobId(next), timestamp: 1_000, delay: 4_000 },
        },
      ]);

      now.mockReturnValue(6_000);
      await dispatcher.enqueue([{ ...next, retryAt }]);
      expect(queue.addBulk).toHaveBeenLastCalledWith([
        { name: 'step', data: next, opts: { jobId: stepJobId(next), timestamp: 6_000, delay: 0 } },
      ]);
    } finally {
      now.mockRestore();
      await dispatcher.close();
    }
  });
});

const step: StepJob = { runId: 'run', nodeId: 'submit:order', iteration: 0, attempt: 1 };

it('reuses the same idempotency key across attempts and recovered jobs', () => {
  const retry: StepJob = { ...step, attempt: 2 };
  const resume: StepJob = { ...retry, resume: true };
  expect(stepIdempotencyKey(step)).toBe('run:submit%3Aorder:0');
  expect(stepIdempotencyKey(retry)).toBe(stepIdempotencyKey(step));
  expect(stepIdempotencyKey(resume)).toBe(stepIdempotencyKey(step));
});

it('distinguishes runs, nodes, and iterations, including literal percent escapes', () => {
  const keys = [
    step,
    { ...step, runId: 'other' },
    { ...step, nodeId: 'submit%3Aorder' },
    { ...step, iteration: 1 },
  ].map(stepIdempotencyKey);
  expect(new Set(keys).size).toBe(keys.length);
});

it('encodes unsafe header characters and bounds long keys deterministically', () => {
  expect(stepIdempotencyKey({ ...step, nodeId: '新\r\n' })).toBe('run:%E6%96%B0%0D%0A:0');
  const long = { ...step, nodeId: 'a'.repeat(300) };
  const key = stepIdempotencyKey(long);
  expect(key).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(stepIdempotencyKey(long)).toBe(key);
  expect(stepIdempotencyKey({ ...long, iteration: 1 })).not.toBe(key);
});
