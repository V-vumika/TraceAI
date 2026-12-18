import { DelayedError, Worker, type WorkerOptions } from 'bullmq';
import {
  db,
  lockRun,
  recordStepSpan,
  remainingRunDurationMs,
  renewStepLease,
  timeOutRun,
  transitionRun,
  withRunEvents,
  type PublishRunEvents,
} from '@traceai/db';
import type { Redis } from 'ioredis';
import { getNodeDefinition } from '@traceai/nodes';
import type { createWorkerMetrics } from '@traceai/telemetry/metrics';
import { SpanStatusCode, withWorkflowStepSpan, type Span } from '@traceai/telemetry/spans';
import { loadRunGraph } from './run-graph';
import {
  runCancellationKey,
  stepQueueName,
  type CompiledGraph,
  type StepDispatch,
  type StepDispatcher,
  type StepJob,
} from '@traceai/engine';
import { claimStep, type ClaimedStep } from './claim';
import { advance, type StepCompletion } from './advance';
import { traceFailureSummary } from './execution-error';
import {
  defaultWorkspaceStepConcurrency,
  releaseWorkspaceSlot,
  renewWorkspaceSlot,
  tryAcquireWorkspaceSlot,
  type WorkspaceSlot,
} from './workspace-semaphore';

type ClaimedHandler = (
  step: ClaimedStep,
  job: StepJob,
  graph: CompiledGraph | undefined,
  signal: AbortSignal,
) => void | StepCompletion | Promise<void | StepCompletion>;

type Dispatcher = Pick<StepDispatcher, 'enqueue'>;
type WorkerMetrics = ReturnType<typeof createWorkerMetrics>;
const workspaceSlotUnavailable = new Error('Workspace slot is unavailable');

export async function processStepJob(
  job: StepJob,
  redis: Redis,
  onClaimed: ClaimedHandler,
  dispatcher: Dispatcher,
  workspaceConcurrency = defaultWorkspaceStepConcurrency,
  publish?: PublishRunEvents,
  metrics?: WorkerMetrics,
): Promise<void | 'deferred'> {
  let permit: WorkspaceSlot | undefined;
  let completion: { ready: StepDispatch[]; finishedAt: number } | undefined;
  try {
    const claimed = await withRunEvents(db, publish, async (tx) => {
      // Use the same lock order as advance, which may cancel queued steps.
      const run = await lockRun(tx, job.runId);
      if (
        !run ||
        (run.status !== 'queued' &&
          run.status !== 'running' &&
          !(job.resume && run.status === 'waiting'))
      )
        return;
      if (run.maxDurationMs !== null && (await timeOutRun(tx, job.runId))) return;
      const step = await claimStep(job, tx);
      if (!step?.leaseId) return;
      const slot = await tryAcquireWorkspaceSlot(
        tx,
        redis,
        step.runId,
        step.leaseId,
        workspaceConcurrency,
      );
      // Roll back the claim so deferral preserves the attempt and its timing.
      if (!slot) throw workspaceSlotUnavailable;
      permit = slot;
      const graph = await loadRunGraph(redis, step.runId, tx);
      const remainingMs =
        run.maxDurationMs === null ? null : await remainingRunDurationMs(tx, job.runId);
      if (remainingMs !== null && remainingMs <= 0) {
        await timeOutRun(tx, job.runId);
        return;
      }
      const deadlineAt = remainingMs === null ? null : performance.now() + remainingMs;
      if (run.status === 'queued' || run.status === 'waiting') {
        await transitionRun(tx, step.runId, run.status, 'running');
      }
      return { step, graph, deadlineAt, slot };
    });
    if (claimed) {
      completion = await withWorkflowStepSpan(job, (span) =>
        executeWithLease(job, redis, onClaimed, claimed, span, publish, metrics),
      );
    }
  } catch (error) {
    if (error === workspaceSlotUnavailable) return 'deferred';
    throw error;
  } finally {
    if (permit) {
      await releaseWorkspaceSlot(redis, permit).catch(() => {
        console.warn('Workspace permit release failed; the permit will expire', {
          runId: job.runId,
        });
      });
    }
  }
  if (completion?.ready.length) {
    await dispatcher.enqueue(completion.ready);
    metrics?.scheduling.observe((performance.now() - completion.finishedAt) / 1000);
  }
}

async function executeWithLease(
  job: StepJob,
  redis: Redis,
  onClaimed: ClaimedHandler,
  claimed: {
    step: ClaimedStep;
    graph: CompiledGraph | undefined;
    deadlineAt: number | null;
    slot: WorkspaceSlot;
  },
  span: Span,
  publish?: PublishRunEvents,
  metrics?: WorkerMetrics,
) {
  const leaseId = claimed.slot.token;
  // The no-op tracer can return the parent's context. Only save a recorded step ID.
  if (span.isRecording()) {
    await recordStepSpan(
      db,
      { id: claimed.step.id, attempt: job.attempt, leaseId },
      span.spanContext().spanId,
    ).catch(() => {
      console.warn('Could not save the step span ID', { runId: job.runId, nodeId: job.nodeId });
    });
  }
  const remainingMs = claimed.deadlineAt === null ? null : claimed.deadlineAt - performance.now();
  if (remainingMs !== null && remainingMs <= 0) {
    span.setAttribute('step.status', 'timed_out');
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'Workflow timed out.' });
    await withRunEvents(db, publish, (tx) => timeOutRun(tx, job.runId));
    return;
  }

  const ownership = new AbortController();
  let renewal: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (renewal || ownership.signal.aborted) return;
    renewal = renewWorkspaceSlot(redis, claimed.slot)
      .then(
        (renewed) =>
          renewed && renewStepLease(db, { id: claimed.step.id, attempt: job.attempt, leaseId }),
      )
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
  const deadline = new AbortController();
  const signal = AbortSignal.any([ownership.signal, cancellation.signal, deadline.signal]);
  const deadlineTimer =
    remainingMs === null
      ? undefined
      : setTimeout(
          () =>
            deadline.abort(new DOMException('Run exceeded its maximum duration.', 'TimeoutError')),
          Math.ceil(remainingMs),
        ).unref();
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
    if (ownership.signal.aborted) {
      span.setAttribute('step.status', 'lease_lost');
      return;
    }
    if (!result) {
      if (deadline.signal.aborted) {
        span.setAttribute('step.status', 'timed_out');
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'Workflow timed out.' });
        await withRunEvents(db, publish, (tx) => timeOutRun(tx, job.runId));
      }
      return;
    }
    const cancelled = result.status === 'error' && result.error.code === 'cancelled';
    const finishedAt = performance.now();
    if (metrics) {
      const labels = {
        status: cancelled ? 'cancelled' : result.status,
        node_type: getNodeDefinition(result.nodeType ?? '')?.type ?? 'unknown',
      };
      metrics.steps.inc(labels);
      if (Number.isFinite(result.durationMs) && result.durationMs >= 0) {
        metrics.duration.observe(labels, result.durationMs / 1000);
      }
    }
    span.setAttribute('step.status', cancelled ? 'cancelled' : result.status);
    if (result.status === 'error' && !cancelled) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: traceFailureSummary(result.error) });
    }
    const ready = await withRunEvents(
      db,
      publish,
      (tx) => advance(tx, job, claimed.graph, result, leaseId),
      {
        isolationLevel: 'read committed',
      },
    );
    return { ready, finishedAt };
  } finally {
    finished = true;
    clearTimeout(deadlineTimer);
    clearInterval(cancellationTimer);
    clearInterval(timer);
    await renewal;
  }
}

export function createStepWorker(
  options: WorkerOptions,
  redis: Redis,
  onClaimed: ClaimedHandler,
  dispatcher: Dispatcher,
  workspaceConcurrency = defaultWorkspaceStepConcurrency,
  publish?: PublishRunEvents,
  metrics?: WorkerMetrics,
) {
  return new Worker<StepJob, void>(
    stepQueueName,
    async (job, token) => {
      const outcome = await processStepJob(
        job.data,
        redis,
        onClaimed,
        dispatcher,
        workspaceConcurrency,
        publish,
        metrics,
      );
      if (outcome !== 'deferred') return;
      await job.moveToDelayed(Date.now() + 1000 + Math.floor(Math.random() * 250), token);
      throw new DelayedError();
    },
    options,
  );
}
