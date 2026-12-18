import { eq } from 'drizzle-orm';
import {
  cancelRemainingSteps,
  lockRun,
  stepRuns,
  timeOutRun,
  transitionRun,
  transitionStep,
  type RunTransaction,
} from '@traceai/db';
import {
  calculateRetryDelayMs,
  maxStepDispatchTimestamp,
  nextPendingStatus,
  type CompiledGraph,
  type NodeResult,
  type StepDispatch,
  type StepJob,
} from '@traceai/engine';

export type StepCompletion = (
  | Extract<NodeResult, { status: 'success' | 'waiting' }>
  | (Extract<NodeResult, { status: 'error' }> & { maxRetries?: number })
) & { nodeType?: string };
type StepState = Pick<
  typeof stepRuns.$inferSelect,
  'nodeId' | 'iteration' | 'status' | 'branch' | 'resumeAt'
>;
const terminalStepStatuses = new Set(['succeeded', 'failed', 'skipped', 'cancelled']);
const runnableStepStatuses = new Set(['queued', 'running', 'retrying']);

export async function advance(
  tx: RunTransaction,
  job: StepJob,
  workflowGraph: CompiledGraph | undefined,
  result: StepCompletion,
  leaseId?: string,
): Promise<StepDispatch[]> {
  const run = await lockRun(tx, job.runId);
  if (!run || run.status === 'timed_out') return [];
  // A replay completes independently of the rest of its pinned workflow.
  const graph = run.isReplay ? undefined : workflowGraph;
  if (run.status === 'running' && run.maxDurationMs !== null && (await timeOutRun(tx, job.runId))) {
    return [];
  }
  const step = leaseId === undefined ? job : { ...job, leaseId };
  const captured = result.logs.length > 0 ? { logs: result.logs } : {};

  if (run.status === 'cancelled') {
    await transitionStep(tx, step, 'running', 'cancelled', {
      ...captured,
      branch: null,
      output: result.status === 'success' ? result.output : undefined,
      error: result.status === 'error' ? result.error : null,
    });
    return [];
  }

  if (result.status === 'waiting' && run.status !== 'running') {
    await transitionStep(tx, step, 'running', 'cancelled', captured);
    return [];
  }

  if (
    run.status === 'running' &&
    result.status === 'error' &&
    job.attempt <= (result.maxRetries ?? 0)
  ) {
    const nowMs = Date.now();
    const delay = calculateRetryDelayMs(result.error, job.attempt, { nowMs });
    if (delay !== undefined && nowMs + delay <= maxStepDispatchTimestamp) {
      const retryAt = new Date(nowMs + delay);
      const attempt = job.attempt + 1;
      const scheduled = await transitionStep(tx, step, 'running', 'retrying', {
        ...captured,
        attempt,
        retryAt,
        error: result.error,
        branch: null,
      });
      return scheduled ? [{ ...job, attempt, retryAt }] : [];
    }
  }

  const completed =
    result.status === 'success'
      ? await transitionStep(tx, step, 'running', 'succeeded', {
          ...captured,
          output: result.output,
          branch: result.branch ?? null,
          ...(job.attempt > 1 && { error: null }),
        })
      : result.status === 'waiting'
        ? await transitionStep(tx, step, 'running', 'waiting', {
            ...captured,
            resumeAt: result.resumeAt,
          })
        : await transitionStep(tx, step, 'running', 'failed', {
            ...captured,
            error: result.error,
            branch: null,
            output: graph?.continueOnError.has(job.nodeId) ? { error: result.error } : undefined,
          });
  if (!completed || run.status !== 'running') return [];

  const steps = await tx
    .select({
      nodeId: stepRuns.nodeId,
      iteration: stepRuns.iteration,
      status: stepRuns.status,
      branch: stepRuns.branch,
      resumeAt: stepRuns.resumeAt,
    })
    .from(stepRuns)
    .where(eq(stepRuns.runId, job.runId));
  if (
    steps.some(({ nodeId, status }) => status === 'failed' && !graph?.continueOnError.has(nodeId))
  ) {
    await transitionRun(tx, job.runId, 'running', 'failed');
    await cancelRemainingSteps(tx, job.runId);
    return [];
  }

  const ready: StepDispatch[] = [];
  if (result.status === 'waiting') {
    // Timestamps outside BullMQ's exact score range can still be picked up by the reconciler.
    if (result.resumeAt.getTime() <= maxStepDispatchTimestamp) {
      ready.push({ ...job, resume: true, resumeAt: result.resumeAt });
    }
  } else if (graph) {
    ready.push(...(await scheduleChildren(tx, job, graph, steps)));
  }
  if (steps.every(({ status }) => terminalStepStatuses.has(status))) {
    await transitionRun(tx, job.runId, 'running', 'succeeded');
  } else if (
    steps.some(({ status, resumeAt }) => status === 'waiting' && resumeAt) &&
    !steps.some(({ status }) => runnableStepStatuses.has(status))
  ) {
    await transitionRun(tx, job.runId, 'running', 'waiting');
  }
  return ready;
}

async function scheduleChildren(
  tx: RunTransaction,
  job: StepJob,
  graph: CompiledGraph,
  steps: StepState[],
) {
  const children = graph.children.get(job.nodeId);
  if (!children?.length) return [];
  const states = new Map(
    steps.filter(({ iteration }) => iteration === job.iteration).map((step) => [step.nodeId, step]),
  );

  const ready: StepJob[] = [];
  const candidates = new Set(children);
  for (const nodeId of graph.topologicalOrder) {
    const step = states.get(nodeId);
    if (!candidates.has(nodeId) || step?.status !== 'pending') continue;
    const status = nextPendingStatus(graph, nodeId, states);
    if (status === 'pending') continue;

    const next = { runId: job.runId, nodeId, iteration: job.iteration, attempt: 1 };
    if (!(await transitionStep(tx, next, 'pending', status))) continue;
    // Keep the run-wide snapshot in sync for the terminal-state check.
    step.status = status;
    if (status === 'queued') {
      ready.push(next);
    } else {
      for (const child of graph.children.get(nodeId) ?? []) candidates.add(child);
    }
  }
  return ready;
}
