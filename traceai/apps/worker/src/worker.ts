import { Worker, type WorkerOptions } from 'bullmq';
import { db, lockRun, renewStepLease, transitionRun } from '@traceai/db';
import type { Redis } from 'ioredis';
import { loadRunGraph } from './run-graph';
import {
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

  let ready;
  try {
    const result = await onClaimed(claimed.step, job, claimed.graph, ownership.signal);
    if (!result || ownership.signal.aborted) return;
    ready = await db.transaction((tx) => advance(tx, job, claimed.graph, result, leaseId), {
      isolationLevel: 'read committed',
    });
  } finally {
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
