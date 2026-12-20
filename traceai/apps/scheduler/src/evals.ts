import { setTimeout as delay } from 'node:timers/promises';
import {
  db, evalResults, evalRuns, insertRun, stepRuns, withRunEvents, workflowRuns, workflowVersions,
  type PublishRunEvents, type RunTransaction,
} from '@traceai/db';
import {
  planEvalSteps, prepareEvalScorers, selectRunOutput, type EvalScore, type PreparedEvalScorer,
  type StepDispatcher, type StepJob,
} from '@traceai/engine';
import type { Graph } from '@traceai/nodes';
import { and, count, desc, eq, gt, inArray, isNull, isNotNull, notExists, or, sql } from 'drizzle-orm';
import { failedJudgeScore, type JudgeItem, type ScoreEvalJudge } from './eval-judge';

const activeEvals = ['queued', 'running'] as const;
const activeRuns = ['queued', 'running', 'waiting'];
const finishedRuns = ['succeeded', 'failed', 'cancelled', 'timed_out'] as const;
type Outcome = typeof finishedRuns[number];
type Scorers = typeof evalRuns.$inferSelect['scorers'];
const pollIntervalMs = 5_000;
const batchSize = 100;
const judgeTimeoutMs = 20_000;
const clock = sql`clock_timestamp()`;

type FinishedItem = JudgeItem & {
  id: string;
  status: Outcome;
  costUsd: string | null;
  latencyMs: number | null;
};
type PendingJudgment = { item: FinishedItem; scorers: PreparedEvalScorer[] };
type EvaluationWork = { jobs: StepJob[]; judgment?: PendingJudgment | undefined };

function elapsedRunMs(start: Date | null, finish: Date | null) {
  if (!start || !finish) return null;
  const duration = Math.max(0, finish.getTime() - start.getTime());
  return duration <= 2_147_483_647 ? duration : null;
}

function saveFinishedItem(
  connection: Pick<RunTransaction, 'update'>, item: FinishedItem, scores: EvalScore[], claimed = false,
) {
  return connection.update(evalResults).set({
    status: item.status,
    output: item.output === null ? sql`'null'::jsonb` : item.output ?? null,
    scores,
    passed: item.status !== 'succeeded' ? false : scores.length ? scores.every((entry) => entry.passed) : null,
    costUsd: item.costUsd,
    latencyMs: item.latencyMs,
    judgeDeadlineAt: null,
  }).where(and(eq(evalResults.id, item.id), eq(evalResults.status, 'running'),
    claimed ? gt(evalResults.judgeDeadlineAt, clock) : undefined));
}

async function recordFinishedItems(
  tx: RunTransaction, evalRunId: string, graph: Graph, nodeId: string | null, scorers: Scorers,
) {
  const finished = await tx.select({
    id: evalResults.id, runId: workflowRuns.id, status: workflowRuns.status,
    output: workflowRuns.output, hasOutput: isNotNull(workflowRuns.output), input: evalResults.input,
    expectedOutput: evalResults.expectedOutput, hasExpectedOutput: isNotNull(evalResults.expectedOutput),
    startedAt: workflowRuns.startedAt, finishedAt: workflowRuns.finishedAt, createdAt: workflowRuns.createdAt,
    executionEvalId: workflowRuns.evalRunId, hadJudgeClaim: isNotNull(evalResults.judgeDeadlineAt),
  }).from(evalResults).leftJoin(workflowRuns, eq(evalResults.runId, workflowRuns.id))
    .where(and(eq(evalResults.evalRunId, evalRunId), eq(evalResults.status, 'running'),
      or(isNull(workflowRuns.id), inArray(workflowRuns.status, finishedRuns)),
      or(isNull(evalResults.judgeDeadlineAt), sql`${evalResults.judgeDeadlineAt} <= ${clock}`)))
    .orderBy(evalResults.datasetItemId);
  if (!finished.length) return;
  const prepared = prepareEvalScorers(scorers, { invalidConfig: 'fail-scorer' });
  const needsJudge = prepared.some((scorer) => scorer.kind === 'judge');
  let judgment: PendingJudgment | undefined;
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
    const item: FinishedItem = {
      id: result.id, status, input: result.input, output,
      expectedOutput: result.hasExpectedOutput ? result.expectedOutput : undefined,
      // Eval-mode runs mock billable providers. A missing or unmarked run has no known cost.
      costUsd: result.executionEvalId === evalRunId ? '0' : null,
      latencyMs: elapsedRunMs(result.startedAt ?? result.createdAt, result.finishedAt),
    };
    if (needsJudge && output !== undefined && !result.hadJudgeClaim) {
      if (!judgment) {
        const [claimed] = await tx.update(evalResults).set({ judgeDeadlineAt: sql`${clock} + interval '60 seconds'` })
          .where(and(eq(evalResults.id, item.id), eq(evalResults.status, 'running'), isNull(evalResults.judgeDeadlineAt)))
          .returning({ id: evalResults.id });
        if (claimed) judgment = { item, scorers: prepared };
      }
      continue;
    }
    const scores = prepared.map((scorer) => scorer.kind === 'deterministic'
      ? scorer.score(item.output, item.expectedOutput)
      : failedJudgeScore(result.hadJudgeClaim ? 'The judge attempt expired before its grade was saved.' : 'No output was recorded.'));
    await saveFinishedItem(tx, item, scores);
  }
  return judgment;
}

async function advanceEvaluation(tx: RunTransaction, id: string, signal: AbortSignal): Promise<EvaluationWork | undefined> {
  // A stale scheduler leader must recheck both the status and the available slots under this lock.
  const [evaluation] = await tx.select({
    versionId: evalRuns.versionId, workflowId: evalRuns.workflowId,
    concurrency: evalRuns.concurrency, nodeId: evalRuns.nodeId,
    status: evalRuns.status, scorers: evalRuns.scorers, definition: workflowVersions.definition,
  }).from(evalRuns).innerJoin(workflowVersions, eq(workflowVersions.id, evalRuns.versionId))
    .where(and(eq(evalRuns.id, id), inArray(evalRuns.status, activeEvals)))
    .for('update', { of: evalRuns, skipLocked: true });
  if (!evaluation) return;
  const graph = evaluation.definition as Graph;
  const judgment = await recordFinishedItems(tx, id, graph, evaluation.nodeId, evaluation.scorers);
  const work: EvaluationWork = { jobs: [], judgment };

  // Running result rows keep their slot through judging. A deleted item can still have a live run.
  const running = and(eq(evalResults.evalRunId, id), eq(evalResults.status, 'running'));
  const [items] = await tx.select({ count: count() }).from(evalResults).where(running);
  const [orphans] = await tx.select({ count: count() }).from(workflowRuns).where(and(
    eq(workflowRuns.evalRunId, id), inArray(workflowRuns.status, activeRuns),
    notExists(tx.select({ id: evalResults.id }).from(evalResults)
      .where(and(running, eq(evalResults.runId, workflowRuns.id)))),
  ));
  const activeCount = (items?.count ?? 0) + (orphans?.count ?? 0);
  const slots = Math.max(0, evaluation.concurrency - activeCount);
  if (slots === 0) return work;

  const pending = await tx.select({ id: evalResults.id, input: evalResults.input }).from(evalResults)
    .where(and(eq(evalResults.evalRunId, id), eq(evalResults.status, 'pending')))
    .orderBy(evalResults.datasetItemId).limit(slots).for('update');
  if (pending.length === 0) {
    if (activeCount > 0) return work;
    const states = await tx.select({ status: evalResults.status }).from(evalResults)
      .where(eq(evalResults.evalRunId, id)).groupBy(evalResults.status);
    // A workflow can finish between scanning completed items and counting active runs.
    if (states.some(({ status }) => status === 'running' || status === 'pending')) return work;
    const status = states.length === 0 ? 'cancelled'
      : states.every(({ status }) => status === 'succeeded') ? 'succeeded' : 'failed';
    await tx.update(evalRuns).set({ status, finishedAt: new Date() }).where(eq(evalRuns.id, id));
    return work;
  }

  const steps = planEvalSteps(graph, evaluation.nodeId);
  if (!steps.length) throw new Error('The evaluation target is missing from the pinned version.');
  if (evaluation.status === 'queued') {
    await tx.update(evalRuns).set({ status: 'running', startedAt: new Date() }).where(eq(evalRuns.id, id));
  }
  for (const item of pending) {
    signal.throwIfAborted();
    const { runId, readySteps } = await insertRun(tx, {
      workflowId: evaluation.workflowId, versionId: evaluation.versionId, input: item.input,
      evaluation: { id, nodeId: evaluation.nodeId }, steps,
    });
    await tx.update(evalResults).set({ runId, status: 'running' }).where(eq(evalResults.id, item.id));
    work.jobs.push(...readySteps);
  }
  return work;
}

async function finishJudgment(judgment: PendingJudgment, signal: AbortSignal, judge?: ScoreEvalJudge) {
  const { item, scorers } = judgment;
  const [claim] = await db.select({ id: evalResults.id }).from(evalResults).where(and(
    eq(evalResults.id, item.id), eq(evalResults.status, 'running'),
    sql`${evalResults.judgeDeadlineAt} > ${clock} + ${judgeTimeoutMs} * interval '1 millisecond'`,
  ));
  if (!claim) return;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(judgeTimeoutMs)]);
  const scores: EvalScore[] = [];
  for (const scorer of scorers) {
    signal.throwIfAborted();
    if (scorer.kind === 'deterministic') scores.push(scorer.score(item.output, item.expectedOutput));
    else if (!judge) scores.push(failedJudgeScore('The scheduler has no model judge configured.'));
    else if (deadline.aborted) scores.push(failedJudgeScore('The judge time limit was reached.'));
    else {
      try {
        scores.push(await judge(scorer.config, item, deadline));
      } catch {
        scores.push(failedJudgeScore('The judge could not grade this item.'));
      }
    }
  }
  signal.throwIfAborted();
  await saveFinishedItem(db, item, scores, true);
}

export async function reconcileEvaluation(
  id: string,
  dispatcher: Pick<StepDispatcher, 'enqueue'>,
  signal: AbortSignal,
  publish?: PublishRunEvents,
  judge?: ScoreEvalJudge,
) {
  signal.throwIfAborted();
  const work = await withRunEvents(db, publish, (tx) => advanceEvaluation(tx, id, signal));
  signal.throwIfAborted();
  if (!work) return;
  try {
    // Committed queued steps are recoverable by the regular run reconciler.
    if (work.jobs.length) await dispatcher.enqueue(work.jobs);
  } finally {
    if (work.judgment && !signal.aborted) await finishJudgment(work.judgment, signal, judge);
  }
}

export async function reconcileEvalsOnce(
  dispatcher: Pick<StepDispatcher, 'enqueue'>,
  signal: AbortSignal,
  publish?: PublishRunEvents,
  judge?: ScoreEvalJudge,
) {
  let after: string | undefined;
  while (!signal.aborted) {
    const evaluations: { id: string }[] = await db.select({ id: evalRuns.id }).from(evalRuns)
      .where(and(inArray(evalRuns.status, activeEvals), after ? gt(evalRuns.id, after) : undefined))
      .orderBy(evalRuns.id).limit(batchSize);
    for (const { id } of evaluations) {
      signal.throwIfAborted();
      try {
        await reconcileEvaluation(id, dispatcher, signal, publish, judge);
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
  judge?: ScoreEvalJudge,
) {
  while (!signal.aborted) {
    const nextPass = performance.now() + pollIntervalMs;
    try {
      await reconcileEvalsOnce(dispatcher, signal, publish, judge);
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
