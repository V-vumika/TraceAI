import { createHash } from 'node:crypto';
import { Queue, type QueueOptions } from 'bullmq';

export const stepQueueName = 'steps';

export type StepJob = {
  runId: string;
  nodeId: string;
  iteration: number;
  attempt: number;
  resume?: true;
};

export type StepDispatch = StepJob & { retryAt?: Date; resumeAt?: Date };

// BullMQ uses 12 low bits of a Redis sorted-set score to order jobs due at the same time.
export const maxStepDispatchTimestamp = Math.floor(Number.MAX_SAFE_INTEGER / 4096) - 1;

export function stepJobId({ runId, nodeId, iteration, attempt, resume }: StepJob): string {
  // BullMQ reserves colons in custom IDs. Encode the complete logical key.
  return encodeURIComponent(
    [runId, nodeId, iteration, attempt, ...(resume ? ['resume'] : [])].join(':'),
  );
}

export function stepIdempotencyKey({
  runId,
  nodeId,
  iteration,
}: Pick<StepJob, 'runId' | 'nodeId' | 'iteration'>): string {
  const key = `${runId}:${encodeURIComponent(nodeId)}:${iteration}`;
  // Keep automatic values within the length limit used by APIs such as Stripe.
  return key.length <= 255 ? key : 'sha256:' + createHash('sha256').update(key).digest('hex');
}

export function stepRedisConnection(env: NodeJS.ProcessEnv) {
  return env.REDIS_URL
    ? { url: env.REDIS_URL }
    : { host: env.REDIS_HOST ?? '127.0.0.1', port: Number(env.REDIS_PORT ?? 6379) };
}

export function runCancellationKey(runId: string): string {
  return 'cancel:' + runId;
}

export class StepDispatcher {
  private queue?: Queue<StepJob>;

  constructor(private readonly options: QueueOptions) {}

  private getQueue(): Queue<StepJob> {
    if (!this.queue) this.queue = new Queue<StepJob>(stepQueueName, this.options);
    return this.queue;
  }

  async signalRunCancellation(runId: string): Promise<void> {
    const queue = this.getQueue();
    try {
      const redis = await queue.client;
      await redis.set(runCancellationKey(runId), '1', { EX: 3600 });
    } catch (error) {
      if (this.queue === queue) await this.close();
      throw error;
    }
  }

  async enqueue(steps: StepDispatch[], front = false): Promise<void> {
    if (steps.length === 0) return;
    const timestamp = Date.now();
    const jobs = steps.map(({ retryAt, resumeAt, ...data }) => {
      const scheduledAt = resumeAt ?? retryAt;
      return {
        name: 'step',
        data,
        opts: {
          jobId: stepJobId(data),
          ...(front && { lifo: true }),
          ...(scheduledAt && { timestamp, delay: Math.max(0, scheduledAt.getTime() - timestamp) }),
        },
      };
    });

    // Retry an uncertain write once with identical IDs. Redis may already
    // have accepted some or all of the batch when the connection failed.
    for (let delivery = 1; delivery <= 2; delivery++) {
      const queue = this.getQueue();
      try {
        await queue.addBulk(jobs);
        return;
      } catch (error) {
        if (this.queue === queue) await this.close();
        if (delivery === 2) throw error;
      }
    }
  }

  async close(): Promise<void> {
    const queue = this.queue;
    this.queue = undefined;
    await queue?.close();
  }

  async readJobCounts(): Promise<{ wait: number; active: number }> {
    const queue = this.getQueue();
    try {
      const counts = await queue.getJobCounts('wait', 'active');
      return { wait: counts.wait ?? NaN, active: counts.active ?? NaN };
    } catch (error) {
      if (this.queue === queue) await this.close();
      throw error;
    }
  }

  async recoverJob(step: StepJob, signal: AbortSignal, expiredLease = false): Promise<boolean> {
    signal.throwIfAborted();
    const queue = this.getQueue();
    try {
      const job = await queue.getJob(stepJobId(step));
      const state = await job?.getState();
      signal.throwIfAborted();
      if (!job || state === 'unknown') {
        await this.enqueue([step], expiredLease);
        return true;
      }
      // Only a confirmed expired lease should jump the backlog. Ordinary reconciliation
      // also visits healthy queued jobs and must preserve their FIFO order.
      if (expiredLease && state === 'waiting') {
        await job.changePriority({ priority: 0, lifo: true });
        return true;
      }
      if (state === 'failed' || state === 'completed') {
        try {
          await job.retry(state, { resetAttemptsMade: true, resetAttemptsStarted: true });
          if (expiredLease) await job.changePriority({ priority: 0, lifo: true });
          return true;
        } catch (error) {
          const current = await job.getState();
          signal.throwIfAborted();
          if (current === state) throw error;
          if (current === 'unknown') {
            await this.enqueue([step], expiredLease);
            return true;
          }
        }
      }
    } catch (error) {
      if (this.queue === queue && !signal.aborted) await this.close();
      throw error;
    }
    return false;
  }
}
