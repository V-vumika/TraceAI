import { setTimeout as delay } from 'node:timers/promises';
import {
  db, evalResults, evalRuns, insertRun, stepRuns, withRunEvents, workflowRuns, workflowVersions,
  type PublishRunEvents, type RunTransaction,
} from '@traceai/db';
import { compileEvalScorers, planEvalSteps, selectRunOutput, type StepDispatcher } from '@traceai/engine';
import type { Graph } from '@traceai/nodes';
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';

const activeEvals = ['queued', 'running'] as const;
const activeRuns = ['queued', 'running', 'waiting'];
const finishedRuns = ['succeeded', 'failed', 'cancelled', 'timed_out'] as const;
type Outcome = typeof finishedRuns[number];
type Scorers = typeof evalRuns.$inferSelect['scorers'];
const pollIntervalMs = 5_000;
const batchSize = 100;

function elapsedRunMs(start: Date | null, finish: Date | null) {
  if (!start || !finish) return null;
  const duration = Math.max(0, finish.getTime() - start.getTime());
  return duration <= 2_147_483_647 ? duration : null;
}

async function recordFinishedItems(
  tx: RunTransaction, evalRunId: string, graph: Graph, nodeId: string | null, scorers: Scorers,
) {
  const finished = await tx.select({
    id: evalResults.id, runId: workflowRuns.id, status: workflowRuns.status,
    output: workflowRuns.output, hasOutput: isNotNull(workflowRuns.output),
    expectedOutput: evalResults.expectedOutput, hasExpectedOutput: isNotNull(evalResults.expectedOutput),
    startedAt: workflowRuns.startedAt, finishedAt: workflowRuns.finishedAt, createdAt: workflowRuns.createdAt,
    executionEvalId: workflowRuns.evalRunId,
  }).from(evalResults).leftJoin(workflowRuns, eq(evalResults.runId, workflowRuns.id))
    .where(and(eq(evalResults.evalRunId, evalRunId), eq(evalResults.status, 'running'),
      or(isNull(workflowRuns.id), inArray(workflowRuns.status, finishedRuns))));
  if (!finished.length) return;
  // Scorer configuration was previously stored without validation. Keep those evals moving.
  const score = compileEvalScorers(scorers, { invalidConfig: 'fail-scorer' });
  for (const result of finished) {
    const status = (result.status ?? 'failed') as Outcome;
    let output = status === 'succeeded' && result.hasOutput ? result.output : undefined;
    if (status === 'succeeded' && result.runId && output === undefined) {
      const steps = await tx.select({
        nodeId: stepRuns.nodeId, status: stepRuns.status, branch: stepRuns.branch, output: stepRuns.output,
        hasOutput: sql<boolean>`${stepRuns.status} = 'succeeded' OR ${stepRuns.output} IS NOT NULL`,
      }).from(stepRuns).where(and(eq(stepRuns.runId, result.runId),
        inArray(stepRuns.status, ['succeeded', 'failed']), nodeId ? eq(stepRuns.nodeId, nodeId) : undefined))
        .orderBy(desc(stepRuns.iteration), sql`${stepRuns.finishedAt} DESC NULLS LAST`, desc(stepRuns.id));
      output = selectRunOutput(graph.edges, steps);
    }
    const scores = score(output, result.hasExpectedOutput ? result.expectedOutput : undefined);
    await tx.update(evalResults).set({
      status,
      output: output === null ? sql`'null'::jsonb` : output ?? null,
      scores,
      passed: status !== 'succeeded' ? false : scores.length ? scores.every((entry) => entry.passed) : null,
      // Eval-mode runs mock billable providers. A missing or unmarked run has no known cost.
      costUsd: result.executionEvalId === evalRunId ? '0' : null,
      latencyMs: elapsedRunMs(result.startedAt ?? result.createdAt, result.finishedAt),
    }).where(and(eq(evalResults.id, result.id), eq(evalResults.status, 'running')));
  }
}

async function advanceEvaluation(tx: RunTransaction, id: string, signal: AbortSignal) {
  // A stale scheduler leader must recheck both the status and the available slots under this lock.
  const [evaluation] = await tx.select({
    versionId: evalRuns.versionId, workflowId: evalRuns.workflowId,
    concurrency: evalRuns.concurrency, nodeId: evalRuns.nodeId,
    status: evalRuns.status, scorers: evalRuns.scorers, definition: workflowVersions.definition,
  }).from(evalRuns).innerJoin(workflowVersions, eq(workflowVersions.id, evalRuns.versionId))
    .where(and(eq(evalRuns.id, id), inArray(evalRuns.status, activeEvals)))
    .for('update', { of: evalRuns, skipLocked: true });
  if (!evaluation) return [];
  const graph = evaluation.definition as Graph;
  await recordFinishedItems(tx, id, graph, evaluation.nodeId, evaluation.scorers);

  // An active run can still exist after its dataset item was deleted.
  const linked = tx.select({ id: evalResults.runId }).from(evalResults)
    .where(and(eq(evalResults.evalRunId, id), eq(evalResults.status, 'running')));
  const [active] = await tx.select({ count: count() }).from(workflowRuns).where(and(
    inArray(workflowRuns.status, activeRuns),
    or(eq(workflowRuns.evalRunId, id), inArray(workflowRuns.id, linked)),
  ));
  const activeCount = active?.count ?? 0;
  const slots = Math.max(0, evaluation.concurrency - activeCount);
  if (slots === 0) return [];

  const pending = await tx.select({ id: evalResults.id, input: evalResults.input }).from(evalResults)
    .where(and(eq(evalResults.evalRunId, id), eq(evalResults.status, 'pending')))
    .orderBy(evalResults.datasetItemId).limit(slots).for('update');
  if (pending.length === 0) {
    if (activeCount > 0) return [];
    const states = await tx.select({ status: evalResults.status }).from(evalResults)
      .where(eq(evalResults.evalRunId, id)).groupBy(evalResults.status);
    // A workflow can finish between scanning completed items and counting active runs.
    if (states.some(({ status }) => status === 'running' || status === 'pending')) return [];
    const status = states.length === 0 ? 'cancelled'
      : states.every(({ status }) => status === 'succeeded') ? 'succeeded' : 'failed';
    await tx.update(evalRuns).set({ status, finishedAt: new Date() }).where(eq(evalRuns.id, id));
    return [];
  }

  const steps = planEvalSteps(graph, evaluation.nodeId);
  if (!steps.length) throw new Error('The evaluation target is missing from the pinned version.');
  if (evaluation.status === 'queued') {
    await tx.update(evalRuns).set({ status: 'running', startedAt: new Date() }).where(eq(evalRuns.id, id));
  }
  const jobs = [];
  for (const item of pending) {
    signal.throwIfAborted();
    const { runId, readySteps } = await insertRun(tx, {
      workflowId: evaluation.workflowId, versionId: evaluation.versionId, input: item.input,
      evaluation: { id, nodeId: evaluation.nodeId }, steps,
    });
    await tx.update(evalResults).set({ runId, status: 'running' }).where(eq(evalResults.id, item.id));
    jobs.push(...readySteps);
  }
  return jobs;
}

export async function reconcileEvaluation(
  id: string,
  dispatcher: Pick<StepDispatcher, 'enqueue'>,
  signal: AbortSignal,
  publish?: PublishRunEvents,
) {
  signal.throwIfAborted();
  const jobs = await withRunEvents(db, publish, (tx) => advanceEvaluation(tx, id, signal));
  signal.throwIfAborted();
  // Committed queued steps are recoverable by the regular run reconciler.
  if (jobs.length) await dispatcher.enqueue(jobs);
}

export async function reconcileEvalsOnce(
  dispatcher: Pick<StepDispatcher, 'enqueue'>,
  signal: AbortSignal,
  publish?: PublishRunEvents,
) {
  let after: string | undefined;
  while (!signal.aborted) {
    const evaluations: { id: string }[] = await db.select({ id: evalRuns.id }).from(evalRuns)
      .where(and(inArray(evalRuns.status, activeEvals), after ? gt(evalRuns.id, after) : undefined))
      .orderBy(evalRuns.id).limit(batchSize);
    for (const { id } of evaluations) {
      signal.throwIfAborted();
      try {
        await reconcileEvaluation(id, dispatcher, signal, publish);
      } catch (error) {
        signal.throwIfAborted();
        console.warn('Scheduler could not advance evaluation', id, error);
      }
    }
    if (evaluations.length < batchSize) return;
    after = evaluations.at(-1)?.id;
  }
}

export async function runEvaluations(
  dispatcher: Pick<StepDispatcher, 'enqueue'>,
  signal: AbortSignal,
  publish?: PublishRunEvents,
) {
  while (!signal.aborted) {
    const nextPass = performance.now() + pollIntervalMs;
    try {
      await reconcileEvalsOnce(dispatcher, signal, publish);
    } catch (error) {
      if (!signal.aborted) console.warn('Scheduler evaluation pass failed', error);
    }
    try {
      await delay(Math.max(0, nextPass - performance.now()), undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
