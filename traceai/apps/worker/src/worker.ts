import { Worker, type WorkerOptions } from 'bullmq';
import { db, lockRun, renewStepLease, transitionRun } from '@traceai/db';
import type { Redis } from 'ioredis';
import { loadRunGraph } from './run-graph';
import {
  runCancellationKey,
  stepQueueName,
  type CompiledGraph,
  type StepDispatcher,
  type StepJob,
} from '@traceai/engine';
import { claimStep, type ClaimedStep } from './claim';
import { advance, type StepCompletion } from './advance';

type ClaimedHandler = (
  step: ClaimedStep,
  job: StepJob,
  graph: CompiledGraph | undefined,
  signal: AbortSignal,
) => void | StepCompletion | Promise<void | StepCompletion>;

type Dispatcher = Pick<StepDispatcher, 'enqueue'>;

export async function processStepJob(
  job: StepJob,
  redis: Redis,
  onClaimed: ClaimedHandler,
  dispatcher: Dispatcher,
): Promise<void> {
  const claimed = await db.transaction(async (tx) => {
    // Use the same lock order as advance, which may cancel queued steps.
    const run = await lockRun(tx, job.runId);
    if (
      !run ||
      (run.status !== 'queued' &&
        run.status !== 'running' &&
        !(job.resume && run.status === 'waiting'))
    )
      return;
    const step = await claimStep(job, tx);
    if (!step) return;
    // A failed source load rolls the claim back. Duplicate jobs never touch the cache.
    const graph = await loadRunGraph(redis, step.runId, tx);
    if (run.status === 'queued' || run.status === 'waiting') {
      await transitionRun(tx, step.runId, run.status, 'running');
    }
    return { step, graph };
  });
  const leaseId = claimed?.step.leaseId;
  if (!claimed || !leaseId) return;

  const ownership = new AbortController();
  let renewal: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (renewal || ownership.signal.aborted) return;
    renewal = renewStepLease(db, { id: claimed.step.id, attempt: job.attempt, leaseId })
      .then((renewed) => {
        if (!renewed) ownership.abort();
      })
      .catch(() => {
        ownership.abort();
        console.warn('Step lease renewal failed', {
          runId: job.runId,
          nodeId: job.nodeId,
          attempt: job.attempt,
        });
      })
      .finally(() => {
        renewal = undefined;
      });
  }, 20_000);
  timer.unref();

  const cancellation = new AbortController();
  const signal = AbortSignal.any([ownership.signal, cancellation.signal]);
  let checking = false;
  let finished = false;
  const checkCancellation = async () => {
    if (checking || signal.aborted) return;
    checking = true;
    try {
      if ((await redis.get(runCancellationKey(job.runId))) === '1' && !finished) {
        cancellation.abort();
      }
    } catch {
      // PostgreSQL still closes the run to further scheduling if Redis is unavailable.
    } finally {
      checking = false;
    }
  };
  void checkCancellation();
  const cancellationTimer = setInterval(() => void checkCancellation(), 1000);
  cancellationTimer.unref();

  let ready;
  try {
    let result = await onClaimed(claimed.step, job, claimed.graph, signal);
    if (!result && cancellation.signal.aborted) {
      result = {
        status: 'error',
        error: { code: 'cancelled', message: 'Execution was cancelled.', retryable: false },
        logs: [],
        durationMs: 0,
      };
    }
    if (!result || ownership.signal.aborted) return;
    ready = await db.transaction((tx) => advance(tx, job, claimed.graph, result, leaseId), {
      isolationLevel: 'read committed',
    });
  } finally {
    finished = true;
    clearInterval(cancellationTimer);
    clearInterval(timer);
    await renewal;
  }
  if (ready.length) await dispatcher.enqueue(ready);
}

export function createStepWorker(
  options: WorkerOptions,
  redis: Redis,
  onClaimed: ClaimedHandler,
  dispatcher: Dispatcher,
) {
  return new Worker<StepJob, void>(
    stepQueueName,
    (job) => processStepJob(job.data, redis, onClaimed, dispatcher),
    options,
  );
}
