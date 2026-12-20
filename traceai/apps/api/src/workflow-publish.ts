import { isDeepStrictEqual } from 'node:util';
import { datasetItems, evalResults, evalRuns, publishGates, workflowVersions, type RunTransaction } from '@traceai/db';
import { compileGraphForPublish, selectRunTrigger } from '@traceai/engine';
import type { Graph, GraphNode } from '@traceai/nodes';
import { and, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { writeAuditLog, type PublishGateBlockReason } from './audit-log';
import { createEvaluation } from './create-evaluation';
import { validatePublishCredentials } from './credentials';
import { readEvalSummary } from './eval-report';
import { updatePublishedSchedule } from './runs';

type Workflow = { id: string; workspaceId: string };
type PublishContext = Workflow & { actorId: string };
type Version = { id: string; version: number | null };
type Gate = typeof publishGates.$inferSelect;
type Evaluation = typeof evalRuns.$inferSelect;
type GateSnapshot = NonNullable<Evaluation['publishGate']>;
const active = ['queued', 'running'] as const;
const terminal = ['succeeded', 'failed'] as const;
const percent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 2 });

export async function latestPublishedVersion(tx: RunTransaction, workflowId: string) {
  const [latest] = await tx.select({ id: workflowVersions.id, version: workflowVersions.version }).from(workflowVersions)
    .where(and(eq(workflowVersions.workflowId, workflowId), isNotNull(workflowVersions.version)))
    .orderBy(desc(workflowVersions.version)).limit(1);
  return latest;
}

export async function readEnabledGate(tx: RunTransaction, workflow: Workflow) {
  const [gate] = await tx.select().from(publishGates).where(and(
    eq(publishGates.workflowId, workflow.id), eq(publishGates.workspaceId, workflow.workspaceId), eq(publishGates.enabled, true),
  )).for('share');
  return gate;
}

export async function publishVersion(
  tx: RunTransaction, workflow: PublishContext, graph: Graph, trigger: GraphNode, latest?: Version,
  candidate?: { versionId: string; evalRunId: string },
) {
  const { id: workflowId, workspaceId, actorId } = workflow;
  const version = (latest?.version ?? 0) + 1;
  const fields = { id: workflowVersions.id, version: workflowVersions.version };
  const [published] = await (candidate
    ? tx.update(workflowVersions).set({ version }).where(and(eq(workflowVersions.id, candidate.versionId), isNull(workflowVersions.version)))
      .returning(fields)
    : tx.insert(workflowVersions).values({ workflowId, version, definition: graph }).returning(fields));
  if (!published) throw new Error('Failed to publish workflow version.');
  const nextFireAt = await updatePublishedSchedule(tx, workflowId, published.id, trigger);
  await writeAuditLog(tx, {
    workspaceId, actorId, action: 'workflow.published', targetType: 'workflow_version', targetId: published.id,
    metadata: { workflowId, version, evalRunId: candidate?.evalRunId },
  });
  return { kind: 'published', data: { versionId: published.id, version: published.version, nextFireAt } } as const;
}

function progress(evalRunId: string, baselineEvalRunId: string | null) {
  return { evalRunId, reportUrl: `/evals/${evalRunId}`, baselineEvalRunId };
}

function evaluationSnapshot(evalRunId: string) {
  return sql`SELECT ${evalResults.datasetItemId} AS id, ${evalResults.input} AS input, ${evalResults.expectedOutput} AS expected
    FROM ${evalResults} WHERE ${evalResults.evalRunId} = ${evalRunId}::uuid`;
}

async function snapshotsMatch(tx: RunTransaction, evalRunId: string, other: SQL) {
  const [row] = await tx.execute<{ matches: boolean }>(sql`
    WITH candidate AS (${evaluationSnapshot(evalRunId)}), other AS (${other})
    SELECT NOT EXISTS (
      SELECT 1 FROM candidate FULL JOIN other USING (id)
      WHERE candidate.id IS NULL OR other.id IS NULL OR candidate.input IS DISTINCT FROM other.input
        OR candidate.expected IS DISTINCT FROM other.expected
    ) AS matches
  `);
  return row?.matches === true;
}

async function completedPassRate(tx: RunTransaction, evaluation: Pick<Evaluation, 'id' | 'status'>, itemCount: number) {
  if (!terminal.some((status) => status === evaluation.status)) return null;
  const summary = await readEvalSummary(tx, evaluation.id);
  return summary.finishedCount === itemCount && summary.gradedCount === itemCount && summary.itemCount === itemCount
    ? summary.passRate : null;
}

export async function startGatedPublish(tx: RunTransaction, gate: Gate, graph: Graph, latest: Version | undefined, actorId: string) {
  if (gate.rule.type === 'relative' && !latest) {
    return { kind: 'blocked', detail: 'A relative publish gate needs a published version. Use an absolute gate for the first publish.' } as const;
  }

  // The workflow row serializes starts, so retries can share the same pending evaluation.
  const [pending] = await tx.select({ id: evalRuns.id, publishGate: evalRuns.publishGate }).from(evalRuns)
    .innerJoin(workflowVersions, eq(workflowVersions.id, evalRuns.versionId))
    .where(and(eq(evalRuns.workflowId, gate.workflowId), eq(evalRuns.datasetId, gate.datasetId),
      eq(evalRuns.triggeredBy, 'publish_gate'), inArray(evalRuns.status, active),
      sql`${workflowVersions.definition} = ${JSON.stringify(graph)}::jsonb`,
      sql`${evalRuns.scorers} = ${JSON.stringify(gate.scorers)}::jsonb`,
      sql`${evalRuns.publishGate}->'rule' = ${JSON.stringify(gate.rule)}::jsonb`,
      sql`${evalRuns.publishGate}->>'baseVersionId' IS NOT DISTINCT FROM ${latest?.id ?? null}::text`,
    )).orderBy(desc(evalRuns.createdAt)).limit(1);
  if (pending?.publishGate) {
    return { kind: 'pending', data: progress(pending.id, pending.publishGate.baselineEvalRunId) } as const;
  }

  const [version] = await tx.insert(workflowVersions).values({ workflowId: gate.workflowId, definition: graph })
    .returning({ id: workflowVersions.id });
  if (!version) throw new Error('Failed to save publish candidate.');
  const values = {
    workspaceId: gate.workspaceId, workflowId: gate.workflowId, datasetId: gate.datasetId,
    scorers: gate.scorers, targetType: 'workflow_version', triggeredBy: 'publish_gate',
  } as const;
  const candidate = await createEvaluation(tx, { ...values, versionId: version.id });
  if (!candidate) {
    await tx.delete(workflowVersions).where(eq(workflowVersions.id, version.id));
    return { kind: 'blocked', detail: 'Add items to the publish gate dataset before publishing.' } as const;
  }

  let baselineEvalRunId: string | null = null;
  if (gate.rule.type === 'relative' && latest) {
    const [baseline] = await tx.select({ id: evalRuns.id, status: evalRuns.status }).from(evalRuns).where(and(
      eq(evalRuns.versionId, latest.id), eq(evalRuns.datasetId, gate.datasetId), eq(evalRuns.targetType, 'workflow_version'),
      inArray(evalRuns.status, terminal), sql`${evalRuns.scorers} = ${JSON.stringify(gate.scorers)}::jsonb`,
    )).orderBy(desc(evalRuns.finishedAt), desc(evalRuns.createdAt)).limit(1);
    if (baseline && await snapshotsMatch(tx, candidate.evalRun.id, evaluationSnapshot(baseline.id)) &&
      await completedPassRate(tx, baseline, candidate.itemCount) !== null) {
      baselineEvalRunId = baseline.id;
    } else {
      const created = await createEvaluation(tx, { ...values, versionId: latest.id }, candidate.evalRun.id);
      if (!created || created.itemCount !== candidate.itemCount) throw new Error('Failed to copy evaluation baseline items.');
      baselineEvalRunId = created.evalRun.id;
    }
  }
  const publishGate: GateSnapshot = { rule: gate.rule, baseVersionId: latest?.id ?? null, baselineEvalRunId, itemCount: candidate.itemCount };
  await tx.update(evalRuns).set({ publishGate }).where(eq(evalRuns.id, candidate.evalRun.id));
  await writeAuditLog(tx, {
    workspaceId: gate.workspaceId, actorId, action: 'publish_gate.evaluation_started', targetType: 'evaluation', targetId: candidate.evalRun.id,
    metadata: { workflowId: gate.workflowId, datasetId: gate.datasetId, baselineEvalRunId },
  });
  return { kind: 'pending', data: progress(candidate.evalRun.id, baselineEvalRunId) } as const;
}

export async function finishGatedPublish(tx: RunTransaction, workflow: PublishContext, evalRunId: string, latest: Version | undefined) {
  const [row] = await tx.select({ evaluation: evalRuns, candidate: workflowVersions }).from(evalRuns)
    .innerJoin(workflowVersions, eq(workflowVersions.id, evalRuns.versionId))
    .where(and(eq(evalRuns.id, evalRunId), eq(evalRuns.workflowId, workflow.id),
      eq(evalRuns.workspaceId, workflow.workspaceId), eq(evalRuns.triggeredBy, 'publish_gate')));
  if (!row?.evaluation.publishGate) return { kind: 'missing-evaluation' } as const;
  const { evaluation, candidate } = row;
  const saved = row.evaluation.publishGate;
  if (candidate.version !== null) {
    return { kind: 'published', data: { versionId: candidate.id, version: candidate.version } } as const;
  }
  const data = progress(evaluation.id, saved.baselineEvalRunId);
  async function block(reason: PublishGateBlockReason, detail: string, status: 409 | 422 = 422) {
    await writeAuditLog(tx, {
      workspaceId: workflow.workspaceId, actorId: workflow.actorId,
      action: 'publish_gate.evaluation_blocked', targetType: 'evaluation', targetId: evaluation.id,
      metadata: { workflowId: workflow.id, reason },
    });
    return { kind: 'blocked', detail, status, data } as const;
  }
  const gate = await readEnabledGate(tx, workflow);
  if (!gate || gate.datasetId !== evaluation.datasetId || !isDeepStrictEqual(gate.rule, saved.rule) ||
    !isDeepStrictEqual(gate.scorers, evaluation.scorers) || (latest?.id ?? null) !== saved.baseVersionId) {
    return block('settings_or_version_changed', 'The publish gate or current version changed. Start a new publish evaluation.', 409);
  }
  const baseline = saved.baselineEvalRunId ? await tx.query.evalRuns.findFirst({ where: eq(evalRuns.id, saved.baselineEvalRunId) }) : undefined;
  if (active.some((status) => status === evaluation.status || status === baseline?.status)) {
    return { kind: 'pending', data } as const;
  }
  if (!await snapshotsMatch(tx, evaluation.id, sql`
    SELECT ${datasetItems.id} AS id, ${datasetItems.input} AS input, ${datasetItems.expectedOutput} AS expected
    FROM ${datasetItems} WHERE ${datasetItems.datasetId} = ${evaluation.datasetId}::uuid
  `)) {
    return block('dataset_changed', 'The dataset changed during this evaluation. Start a new publish evaluation.', 409);
  }
  const passRate = await completedPassRate(tx, evaluation, saved.itemCount);
  if (passRate === null) return block('incomplete_grades', 'The publish evaluation did not produce a grade for every item.');

  if (saved.rule.type === 'absolute') {
    if (passRate < saved.rule.min_pass_rate) {
      return block('below_minimum', `Publish blocked. The pass rate was ${percent.format(passRate)} and the gate requires ${percent.format(saved.rule.min_pass_rate)}.`);
    }
  } else {
    const baselineRate = baseline && await completedPassRate(tx, baseline, saved.itemCount);
    if (!baseline || baselineRate == null || !await snapshotsMatch(tx, evaluation.id, evaluationSnapshot(baseline.id))) {
      return block('incomplete_baseline', 'The current published version does not have complete grades for the same dataset items.');
    }
    // Allow a floating-point rounding difference at the exact threshold.
    if (baselineRate - passRate - saved.rule.max_drop > Number.EPSILON) {
      return block('drop_exceeded', `Publish blocked. The pass rate dropped from ${percent.format(baselineRate)} to ${percent.format(passRate)}, exceeding the allowed drop of ${percent.format(saved.rule.max_drop)}.`);
    }
  }

  const graph = candidate.definition as Graph;
  compileGraphForPublish(graph);
  await validatePublishCredentials(tx, workflow.workspaceId, graph);
  return publishVersion(tx, workflow, graph, selectRunTrigger(graph), latest, { versionId: candidate.id, evalRunId });
}
