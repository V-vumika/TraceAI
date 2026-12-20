import { randomUUID } from 'node:crypto';
import { datasetItems, datasets, db, evalResults, evalRuns, workflowRuns, workflowVersions, workflows, workspaces } from '@traceai/db';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';

const workspaceId = randomUUID();
const otherWorkspaceId = randomUUID();
const workflowId = randomUUID();
const otherWorkflowId = randomUUID();
const versionId = randomUUID();
const otherVersionId = randomUUID();
const datasetId = randomUUID();
const otherDatasetId = randomUUID();
const itemId = randomUUID();
const secondItemId = randomUUID();
const otherItemId = randomUUID();
const runId = randomUUID();
const target = { workspaceId, datasetId, workflowId, versionId, targetType: 'workflow_version' } as const;

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(workspaces).values([
      { id: workspaceId, name: 'Eval storage' }, { id: otherWorkspaceId, name: 'Other workspace' },
    ]);
    await tx.insert(workflows).values([
      { id: workflowId, workspaceId, name: 'Workflow to evaluate', definition: {} },
      { id: otherWorkflowId, workspaceId: otherWorkspaceId, name: 'Other workflow', definition: {} },
    ]);
    await tx.insert(workflowVersions).values([
      { id: versionId, workflowId, version: 1, definition: {} },
      { id: otherVersionId, workflowId: otherWorkflowId, version: 1, definition: {} },
    ]);
    await tx.insert(datasets).values([
      { id: datasetId, workspaceId, name: 'Eval examples' },
      { id: otherDatasetId, workspaceId: otherWorkspaceId, name: 'Other examples' },
    ]);
    await tx.insert(datasetItems).values([
      { id: itemId, datasetId, input: 'first' },
      { id: secondItemId, datasetId, input: 'second' },
      { id: otherItemId, datasetId: otherDatasetId, input: 'other' },
    ]);
    await tx.insert(workflowRuns).values({ id: runId, workflowId, workflowVersionId: versionId, status: 'succeeded' });
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx.delete(datasets).where(inArray(datasets.id, [datasetId, otherDatasetId]));
    await tx.delete(workflowRuns).where(eq(workflowRuns.id, runId));
    await tx.delete(workflowVersions).where(inArray(workflowVersions.id, [versionId, otherVersionId]));
    await tx.delete(workflows).where(inArray(workflows.id, [workflowId, otherWorkflowId]));
    await tx.delete(workspaces).where(inArray(workspaces.id, [workspaceId, otherWorkspaceId]));
  });
});

function constraint(name: string) {
  return { cause: { constraint_name: name } };
}

it('stores a node eval and its scored result separately from the execution run', async () => {
  const [evaluation] = await db.insert(evalRuns).values({
    ...target, targetType: 'node', nodeId: 'classify', scorers: [{ type: 'exact', config: {} }],
  }).returning();
  if (!evaluation) throw new Error('Expected an eval run.');
  expect(evaluation).toMatchObject({ status: 'queued', concurrency: 1, triggeredBy: 'manual', aggregate: null });

  const [result] = await db.insert(evalResults).values({
    evalRunId: evaluation.id, datasetId, datasetItemId: itemId,
  }).returning();
  if (!result) throw new Error('Expected an eval result.');
  expect(result).toMatchObject({ runId: null, output: null, passed: null, scores: [], costUsd: null, latencyMs: null });

  const scores = [{ scorer: 'exact', score: 1, passed: true }];
  await db.update(evalResults).set({ runId, output: 'urgent', scores, passed: true, costUsd: '0.001234', latencyMs: 120 })
    .where(eq(evalResults.id, result.id));
  await expect(db.insert(evalResults).values({
    evalRunId: evaluation.id, datasetId, datasetItemId: secondItemId, runId,
  })).rejects.toMatchObject(constraint('eval_results_run_id_uidx'));

  await db.delete(workflowRuns).where(eq(workflowRuns.id, runId));
  expect(await db.query.evalResults.findFirst({ where: eq(evalResults.id, result.id) })).toMatchObject({
    runId: null, output: 'urgent', scores, passed: true, costUsd: '0.001234', latencyMs: 120,
  });
});

it('requires the dataset, workflow and version to agree and checks target shape and concurrency', async () => {
  await expect(db.insert(evalRuns).values({ ...target, datasetId: otherDatasetId }))
    .rejects.toMatchObject(constraint('eval_runs_workspace_dataset_fk'));
  await expect(db.insert(evalRuns).values({ ...target, workflowId: otherWorkflowId, versionId: otherVersionId }))
    .rejects.toMatchObject(constraint('eval_runs_workspace_workflow_fk'));
  await expect(db.insert(evalRuns).values({ ...target, versionId: otherVersionId }))
    .rejects.toMatchObject(constraint('eval_runs_workflow_version_fk'));
  await expect(db.insert(evalRuns).values({ ...target, targetType: 'node' }))
    .rejects.toMatchObject(constraint('eval_runs_target_check'));
  await expect(db.insert(evalRuns).values({ ...target, nodeId: 'classify' }))
    .rejects.toMatchObject(constraint('eval_runs_target_check'));
  await expect(db.insert(evalRuns).values({ ...target, concurrency: 0 }))
    .rejects.toMatchObject(constraint('eval_runs_concurrency_check'));
});

it('keeps one result per item and removes it when its item or evaluation is deleted', async () => {
  const [evaluation] = await db.insert(evalRuns).values(target).returning();
  if (!evaluation) throw new Error('Expected an eval run.');
  const entry = { evalRunId: evaluation.id, datasetId, datasetItemId: itemId };
  await db.insert(evalResults).values([entry, { ...entry, datasetItemId: secondItemId }]);
  await expect(db.insert(evalResults).values(entry)).rejects.toMatchObject(constraint('eval_results_eval_run_item_uidx'));
  await expect(db.insert(evalResults).values({ ...entry, datasetItemId: otherItemId }))
    .rejects.toMatchObject(constraint('eval_results_dataset_item_fk'));
  await expect(db.insert(evalResults).values({ ...entry, datasetId: otherDatasetId, datasetItemId: otherItemId }))
    .rejects.toMatchObject(constraint('eval_results_eval_run_dataset_fk'));
  await db.delete(datasetItems).where(eq(datasetItems.id, secondItemId));
  expect(await db.query.evalResults.findMany({ where: eq(evalResults.evalRunId, evaluation.id) }))
    .toMatchObject([{ datasetItemId: itemId }]);
  await db.delete(evalRuns).where(eq(evalRuns.id, evaluation.id));
  expect(await db.query.evalResults.findMany({ where: eq(evalResults.evalRunId, evaluation.id) })).toEqual([]);
});
