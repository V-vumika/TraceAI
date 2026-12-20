import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  db,
  lockRun,
  remainingRunDurationMs,
  renewStepLease,
  timeOutRun,
  transitionRun,
} from '@traceai/db';
import type { Redis } from 'ioredis';
import { loadRunGraph } from './run-graph';
import type { StepJob } from '@traceai/engine';
import * as telemetry from '@traceai/telemetry/spans';
import { claimStep, type ClaimedStep } from './claim';
import { processStepJob } from './worker';
import { advance, type StepCompletion } from './advance';
import {
  releaseWorkspaceSlot,
  renewWorkspaceSlot,
  tryAcquireWorkspaceSlot,
} from './workspace-semaphore';

vi.mock('@traceai/db', () => ({
  db: { transaction: (fn: (tx: object) => unknown) => fn({}) },
  lockRun: vi.fn(),
  recordStepSpan: vi.fn(),
  remainingRunDurationMs: vi.fn(),
  renewStepLease: vi.fn(),
  timeOutRun: vi.fn(),
  transitionRun: vi.fn(),
  withRunEvents: (_database: unknown, _publish: unknown, run: (tx: object) => unknown) => run({}),
}));
vi.mock('./run-graph', () => ({ loadRunGraph: vi.fn() }));
vi.mock('./claim', () => ({ claimStep: vi.fn() }));
vi.mock('./advance', () => ({ advance: vi.fn() }));
vi.mock('./workspace-semaphore', () => ({
  defaultWorkspaceStepConcurrency: 20,
  releaseWorkspaceSlot: vi.fn(),
  renewWorkspaceSlot: vi.fn(),
  tryAcquireWorkspaceSlot: vi.fn(),
}));
const job: StepJob = { runId: 'run', nodeId: 'step', iteration: 0, attempt: 1 };
const claimed: ClaimedStep = {
  id: 'row',
  runId: job.runId,
  nodeId: job.nodeId,
  iteration: job.iteration,
  attempt: job.attempt,
  retryAt: null,
  queuedAt: null,
  resumeAt: null,
  leaseId: 'lease',
  leaseExpiresAt: new Date(),
  spanId: null,
  status: 'running',
  branch: null,
  startedAt: new Date(),
  createdAt: new Date(),
  finishedAt: null,
  input: null,
  inputCaptured: false,
  output: null,
  error: null,
  logs: null,
};

const get = vi.fn();
const redis = { get } as unknown as Redis;
const dispatcher = { enqueue: vi.fn() };
const loadGraph = vi.mocked(loadRunGraph);
const success: StepCompletion = { status: 'success', output: 'done', logs: [], durationMs: 1 };
const permit = { key: 'sem:ws:workspace', token: 'lease' };

describe('step job processor', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    get.mockResolvedValue(null);
    vi.mocked(tryAcquireWorkspaceSlot).mockResolvedValue(permit);
    vi.mocked(renewWorkspaceSlot).mockResolvedValue(true);
    vi.mocked(releaseWorkspaceSlot).mockResolvedValue(undefined);
    vi.mocked(lockRun).mockResolvedValue({ status: 'queued', maxDurationMs: null, isSingleStepReplay: false, evalNodeId: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('calls the handler with the returned row and waits for its outcome', async () => {
    vi.mocked(claimStep).mockResolvedValue(claimed);
    const graph = {
      topologicalOrder: ['step'],
      parents: new Map(),
      children: new Map(),
      dependencies: new Map(),
      mergeAny: new Set<string>(),
      continueOnError: new Set<string>(),
    };
    loadGraph.mockResolvedValue(graph);
    const failure = new Error('handler failed');
    const handler = vi.fn().mockRejectedValue(failure);
    await expect(processStepJob(job, redis, handler, dispatcher)).rejects.toBe(failure);
    expect(claimStep).toHaveBeenCalledWith(job, {});
    expect(transitionRun).toHaveBeenCalledExactlyOnceWith({}, job.runId, 'queued', 'running');
    expect(handler).toHaveBeenCalledExactlyOnceWith(claimed, job, graph, expect.any(AbortSignal));
    expect(loadGraph).toHaveBeenCalledWith(redis, job.runId, {});
    expect(releaseWorkspaceSlot).toHaveBeenCalledExactlyOnceWith(redis, permit);
  });

  it('propagates a graph load failure without entering the handler', async () => {
    const failure = new Error('source unavailable');
    vi.mocked(claimStep).mockResolvedValue(claimed);
    loadGraph.mockRejectedValue(failure);
    const handler = vi.fn();
    await expect(processStepJob(job, redis, handler, dispatcher)).rejects.toBe(failure);
    expect(transitionRun).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(releaseWorkspaceSlot).toHaveBeenCalledExactlyOnceWith(redis, permit);
  });

  it('defers a claimed step when its workspace is at capacity', async () => {
    vi.mocked(claimStep).mockResolvedValue(claimed);
    vi.mocked(tryAcquireWorkspaceSlot).mockResolvedValue(undefined);
    const handler = vi.fn();
    await expect(processStepJob(job, redis, handler, dispatcher, 2)).resolves.toBe('deferred');
    expect(tryAcquireWorkspaceSlot).toHaveBeenCalledExactlyOnceWith(
      {},
      redis,
      job.runId,
      'lease',
      2,
    );
    expect(loadGraph).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(transitionRun).not.toHaveBeenCalled();
    expect(releaseWorkspaceSlot).not.toHaveBeenCalled();
  });

  it('skips execution when Redis cannot confirm workspace capacity', async () => {
    vi.mocked(claimStep).mockResolvedValue(claimed);
    vi.mocked(tryAcquireWorkspaceSlot).mockRejectedValue(new Error('Redis unavailable'));
    const handler = vi.fn();
    await expect(processStepJob(job, redis, handler, dispatcher)).rejects.toThrow(
      'Redis unavailable',
    );
    expect(handler).not.toHaveBeenCalled();
    expect(transitionRun).not.toHaveBeenCalled();
  });

  it('acknowledges an unmatched claim without invoking the handler', async () => {
    vi.mocked(claimStep).mockResolvedValue(undefined);
    const handler = vi.fn();
    await expect(processStepJob(job, redis, handler, dispatcher)).resolves.toBeUndefined();
    expect(loadGraph).not.toHaveBeenCalled();
    expect(transitionRun).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(dispatcher.enqueue).not.toHaveBeenCalled();
  });

  it('propagates database errors to BullMQ and skips processing', async () => {
    const failure = new Error('database unavailable');
    vi.mocked(claimStep).mockRejectedValue(failure);
    const handler = vi.fn();
    await expect(processStepJob(job, redis, handler, dispatcher)).rejects.toBe(failure);
    expect(handler).not.toHaveBeenCalled();
  });

  it('records a searchable failure summary while saving the original step error', async () => {
    vi.mocked(claimStep).mockResolvedValue(claimed);
    vi.mocked(advance).mockResolvedValue([]);
    const setStatus = vi.fn();
    const span = { isRecording: () => false, setAttribute: vi.fn(), setStatus } as unknown as telemetry.Span;
    vi.spyOn(telemetry, 'withWorkflowStepSpan').mockImplementation((_job, run) => run(span));
    const result: StepCompletion = {
      status: 'error',
      error: {
        code: 'http-error', message: 'Private request details', retryable: true,
        details: { status: 503, retryAfter: 'Private header' },
      },
      logs: [], durationMs: 12,
    };
    await processStepJob(job, redis, async () => result, dispatcher);
    expect(setStatus).toHaveBeenCalledExactlyOnceWith({
      code: telemetry.SpanStatusCode.ERROR, message: 'HTTP request failed (HTTP 503).',
    });
    expect(advance).toHaveBeenCalledExactlyOnceWith({}, job, undefined, result, 'lease');
  });

  it('renews every 20 seconds during execution and stops after saving the result', async () => {
    vi.useFakeTimers();
    vi.mocked(claimStep).mockResolvedValue(claimed);
    vi.mocked(renewStepLease).mockResolvedValue(true);
    vi.mocked(advance).mockResolvedValue([]);
    let finish: (() => void) | undefined;
    const handler = () =>
      new Promise<StepCompletion>((resolve) => {
        finish = () => resolve(success);
      });
    const pending = processStepJob(job, redis, handler, dispatcher);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(renewStepLease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_001);
    expect(renewStepLease).toHaveBeenCalledTimes(2);
    expect(renewStepLease).toHaveBeenLastCalledWith(db, {
      id: claimed.id,
      attempt: 1,
      leaseId: 'lease',
    });
    finish?.();
    await pending;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(renewStepLease).toHaveBeenCalledTimes(2);
    expect(advance).toHaveBeenCalledExactlyOnceWith({}, job, undefined, success, 'lease');
  });

  it.each(['step lease lost', 'database error', 'workspace permit lost'] as const)(
    'abandons the result when renewal fails (%s)',
    async (failure) => {
      vi.useFakeTimers();
      vi.mocked(claimStep).mockResolvedValue(claimed);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      if (failure === 'database error') {
        vi.mocked(renewStepLease).mockRejectedValue(new Error('database unavailable'));
      } else if (failure === 'workspace permit lost') {
        vi.mocked(renewWorkspaceSlot).mockResolvedValue(false);
      } else {
        vi.mocked(renewStepLease).mockResolvedValue(false);
      }
      const abort = vi.fn();
      const pending = processStepJob(
        job,
        redis,
        (_step, _job, _graph, signal) =>
          new Promise<StepCompletion>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                abort();
                resolve(success);
              },
              { once: true },
            );
          }),
        dispatcher,
      );
      await vi.advanceTimersByTimeAsync(20_000);
      await pending;
      expect(abort).toHaveBeenCalledTimes(1);
      expect(advance).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(failure === 'database error' ? 1 : 0);
      expect(releaseWorkspaceSlot).toHaveBeenCalledExactlyOnceWith(redis, permit);
      if (failure === 'workspace permit lost') expect(renewStepLease).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['succeeded', 'failed', 'cancelled', 'timed_out'])(
    'does not claim jobs from a %s run',
    async (status) => {
      vi.mocked(lockRun).mockResolvedValue({ status, maxDurationMs: null, isSingleStepReplay: false, evalNodeId: null });
      const handler = vi.fn();
      await processStepJob(job, redis, handler, dispatcher);
      expect(claimStep).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it('persists a run timeout when the executor returns without a result after abort', async () => {
    vi.useFakeTimers();
    vi.mocked(lockRun).mockResolvedValue({ status: 'running', maxDurationMs: 100, isSingleStepReplay: false, evalNodeId: null });
    vi.mocked(claimStep).mockResolvedValue(claimed);
    vi.mocked(remainingRunDurationMs).mockResolvedValue(50);
    vi.mocked(timeOutRun).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const handler = (_step: ClaimedStep, _job: StepJob, _graph: unknown, signal: AbortSignal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    const pending = processStepJob(job, redis, handler, dispatcher);
    await vi.advanceTimersByTimeAsync(50);
    await pending;
    expect(timeOutRun).toHaveBeenCalledTimes(2);
    expect(advance).not.toHaveBeenCalled();
    expect(dispatcher.enqueue).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
