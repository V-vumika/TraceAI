import { randomUUID } from 'node:crypto';
import { auditLogs, datasetItems, datasets, db, evalResults, evalRuns, memberships, publishGates, scheduleTriggers,
  users, workflows, workflowVersions, workspaces } from '@traceai/db';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { app } from './server';

const workspaceId = randomUUID();
const ownerId = randomUUID();
const outsiderId = randomUUID();
const workflowIds: string[] = [];
const auth = (id = ownerId) => ({ authorization: `Bearer ${app.jwt.sign({ sub: id, email: `${id}@example.test` })}` });
type Rule = NonNullable<typeof publishGates.$inferInsert['rule']>;
const scheduleGraph = (cron = '15 * * * *') => ({
  nodes: [{ id: 'trigger', position: { x: 0, y: 0 }, data: { nodeType: 'schedule-trigger', config: { cron, timezone: 'UTC' } } }],
  edges: [],
});

beforeAll(async () => {
  await app.ready();
  await db.transaction(async (tx) => {
    await tx.insert(users).values([ownerId, outsiderId].map((id) => ({
      id, name: 'Publish evaluation test', email: `${id}@example.test`, passwordHash: 'unused',
    })));
    await tx.insert(workspaces).values({ id: workspaceId, name: 'Gated publish test' });
    await tx.insert(memberships).values({ workspaceId, userId: ownerId, role: 'owner' });
  });
});

afterAll(async () => {
  await app.close();
  await db.transaction(async (tx) => {
    await tx.delete(publishGates).where(eq(publishGates.workspaceId, workspaceId));
    await tx.delete(datasets).where(eq(datasets.workspaceId, workspaceId));
    if (workflowIds.length) {
      await tx.delete(scheduleTriggers).where(inArray(scheduleTriggers.workflowId, workflowIds));
      await tx.delete(workflowVersions).where(inArray(workflowVersions.workflowId, workflowIds));
      await tx.delete(workflows).where(inArray(workflows.id, workflowIds));
    }
    await tx.delete(memberships).where(eq(memberships.workspaceId, workspaceId));
    await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
    await tx.delete(users).where(inArray(users.id, [ownerId, outsiderId]));
  });
});

async function fixture(rule?: Rule) {
  const id = randomUUID();
  const datasetId = randomUUID();
  const graph = scheduleGraph();
  workflowIds.push(id);
  await db.transaction(async (tx) => {
    await tx.insert(workflows).values({ id, workspaceId, name: 'Scheduled workflow', definition: {}, draftGraph: graph });
    await tx.insert(datasets).values({ id: datasetId, workspaceId, name: 'Gated cases' });
    await tx.insert(datasetItems).values([1, 2].map((input) => ({ datasetId, input, expectedOutput: input })));
    if (rule) await tx.insert(publishGates).values({
      workflowId: id, workspaceId, datasetId, rule, scorers: [{ type: 'exact', config: {} }],
    });
  });
  const url = `/api/v1/workflows/${id}/publish`;
  return {
    id, datasetId, graph, url,
    publish: (payload: Record<string, unknown> = {}) => app.inject({ method: 'POST', url, payload, headers: auth() }),
    versions: () => db.select().from(workflowVersions).where(eq(workflowVersions.workflowId, id)),
    schedule: () => db.query.scheduleTriggers.findFirst({ where: eq(scheduleTriggers.workflowId, id) }),
  };
}

async function grade(evalRunId: string, passedCount: number) {
  await db.transaction(async (tx) => {
    const items = await tx.select({ id: evalResults.id }).from(evalResults).where(eq(evalResults.evalRunId, evalRunId))
      .orderBy(evalResults.datasetItemId);
    expect(items).toHaveLength(2);
    for (const [index, item] of items.entries()) {
      const passed = index < passedCount;
      await tx.update(evalResults).set({ status: 'succeeded', passed, scores: [{ scorer: 'exact', score: Number(passed), passed }] })
        .where(eq(evalResults.id, item.id));
    }
    await tx.update(evalRuns).set({ status: 'succeeded', finishedAt: new Date() }).where(eq(evalRuns.id, evalRunId));
  });
}

it('starts a single evaluation for concurrent retries and links a blocked candidate without retargeting production', async () => {
  const workflow = await fixture({ type: 'absolute', min_pass_rate: 0.9 });
  const [started, retry] = await Promise.all([workflow.publish(), workflow.publish()]);
  expect(started.statusCode, started.body).toBe(202);
  expect(retry.statusCode, retry.body).toBe(202);
  expect(retry.json()).toEqual(started.json());
  const { evalRunId, reportUrl } = started.json();
  expect(reportUrl).toBe(`/evals/${evalRunId}`);
  expect(started.headers['retry-after']).toBe('3');
  const pending = await workflow.publish({ evalRunId });
  expect(pending.statusCode, pending.body).toBe(202);
  expect(await workflow.schedule()).toBeUndefined();
  expect(await workflow.versions()).toMatchObject([{ version: null, definition: workflow.graph }]);
  expect(await db.query.evalRuns.findFirst({ where: eq(evalRuns.id, evalRunId) })).toMatchObject({
    status: 'queued', targetType: 'workflow_version', triggeredBy: 'publish_gate',
    publishGate: { rule: { type: 'absolute', min_pass_rate: 0.9 }, itemCount: 2 },
  });

  await grade(evalRunId, 1);
  const blocked = await workflow.publish({ evalRunId });
  expect(blocked.statusCode, blocked.body).toBe(422);
  expect(blocked.headers['content-type']).toContain('application/problem+json');
  expect(blocked.json()).toMatchObject({ evalRunId, reportUrl, detail: expect.stringMatching(/50%.*90%/) });
  expect((await workflow.publish({ evalRunId })).statusCode).toBe(422);
  const decisions = await db.select().from(auditLogs).where(eq(auditLogs.targetId, evalRunId)).orderBy(auditLogs.id);
  expect(decisions).toHaveLength(2);
  expect(decisions).toMatchObject([
    { action: 'publish_gate.evaluation_started', actorId: ownerId, workspaceId, metadata: { workflowId: workflow.id } },
    { action: 'publish_gate.evaluation_blocked', actorId: ownerId, workspaceId, metadata: { reason: 'below_minimum' } },
  ]);
  const report = await app.inject({ url: `/api/v1${reportUrl}`, headers: auth() });
  expect(report.statusCode, report.body).toBe(200);
  expect(report.json().summary).toMatchObject({ passRate: 0.5, passedCount: 1 });
  expect(await workflow.versions()).toMatchObject([{ version: null }]);
  expect(await workflow.schedule()).toBeUndefined();
});

it('promotes the evaluated snapshot once at the exact threshold and updates its live schedule', async () => {
  const workflow = await fixture({ type: 'absolute', min_pass_rate: 0.5 });
  const candidate = scheduleGraph('30 * * * *');
  const start = await workflow.publish({ draftGraph: candidate });
  expect(start.statusCode, start.body).toBe(202);
  const { evalRunId } = start.json();
  await grade(evalRunId, 1);
  const [published, retry] = await Promise.all([workflow.publish({ evalRunId }), workflow.publish({ evalRunId })]);
  expect(published.statusCode, published.body).toBe(201);
  expect(retry.statusCode, retry.body).toBe(201);
  expect(retry.json()).toMatchObject({ version: 1, versionId: published.json().versionId });
  expect(await workflow.versions()).toMatchObject([{ id: published.json().versionId, version: 1, definition: candidate }]);
  expect(await workflow.schedule()).toMatchObject({ workflowVersionId: published.json().versionId, cron: '30 * * * *' });
  const publications = await db.select().from(auditLogs).where(eq(auditLogs.targetId, published.json().versionId));
  expect(publications).toHaveLength(1);
  expect(publications[0]).toMatchObject({
    action: 'workflow.published', targetType: 'workflow_version', actorId: ownerId, workspaceId,
    metadata: { workflowId: workflow.id, version: 1, evalRunId },
  });
});

it('evaluates the relative baseline on matching inputs and reuses it when the rule changes', async () => {
  const workflow = await fixture({ type: 'relative', max_drop: 0.4 });
  const noBaseline = await workflow.publish();
  expect(noBaseline.statusCode, noBaseline.body).toBe(422);
  expect(await workflow.versions()).toEqual([]);
  await db.update(publishGates).set({ enabled: false }).where(eq(publishGates.workflowId, workflow.id));
  const original = await workflow.publish();
  expect(original.statusCode, original.body).toBe(201);
  expect(await db.select().from(auditLogs).where(eq(auditLogs.targetId, original.json().versionId))).toMatchObject([
    { action: 'workflow.published', metadata: { workflowId: workflow.id, version: 1 } },
  ]);
  await db.update(publishGates).set({ enabled: true }).where(eq(publishGates.workflowId, workflow.id));

  const start = await workflow.publish({ draftGraph: scheduleGraph('30 * * * *') });
  expect(start.statusCode, start.body).toBe(202);
  const { evalRunId, baselineEvalRunId } = start.json();
  expect(baselineEvalRunId).not.toBe(evalRunId);
  expect(await db.query.evalRuns.findFirst({ where: eq(evalRuns.id, baselineEvalRunId) })).toMatchObject({
    versionId: original.json().versionId, publishGate: null, datasetId: workflow.datasetId,
  });
  await grade(evalRunId, 1);
  expect((await workflow.publish({ evalRunId })).statusCode).toBe(202);
  await grade(baselineEvalRunId, 2);
  const blocked = await workflow.publish({ evalRunId });
  expect(blocked.statusCode, blocked.body).toBe(422);
  expect(blocked.json()).toMatchObject({ detail: expect.stringMatching(/100%.*50%.*40%/), baselineEvalRunId });
  expect(await workflow.schedule()).toMatchObject({ workflowVersionId: original.json().versionId });

  await db.update(publishGates).set({ rule: { type: 'relative', max_drop: 0.5 } }).where(eq(publishGates.workflowId, workflow.id));
  const second = await workflow.publish();
  expect(second.statusCode, second.body).toBe(202);
  expect(second.json().baselineEvalRunId).toBe(baselineEvalRunId);
  const secondId = second.json().evalRunId;
  await grade(secondId, 1);
  const published = await workflow.publish({ evalRunId: secondId });
  expect(published.statusCode, published.body).toBe(201);
  expect(published.json().version).toBe(2);
});

it('refuses stale settings, stale inputs and unrelated report IDs', async () => {
  const workflow = await fixture({ type: 'absolute', min_pass_rate: 1 });
  const other = await fixture();
  const first = await workflow.publish();
  expect(first.statusCode, first.body).toBe(202);
  const { evalRunId } = first.json();
  expect((await other.publish({ evalRunId })).statusCode).toBe(404);
  const outsider = await app.inject({ method: 'POST', url: workflow.url, headers: auth(outsiderId), payload: { evalRunId } });
  expect(outsider.statusCode).toBe(404);

  await db.update(publishGates).set({ rule: { type: 'absolute', min_pass_rate: 0.9 } }).where(eq(publishGates.workflowId, workflow.id));
  const changedRule = await workflow.publish({ evalRunId });
  expect(changedRule.statusCode, changedRule.body).toBe(409);

  const second = await workflow.publish();
  expect(second.statusCode, second.body).toBe(202);
  const secondId = second.json().evalRunId;
  expect(secondId).not.toBe(evalRunId);
  await grade(secondId, 2);
  await db.update(datasetItems).set({ input: 'updated' }).where(eq(datasetItems.datasetId, workflow.datasetId));
  const changedInput = await workflow.publish({ evalRunId: secondId });
  expect(changedInput.statusCode, changedInput.body).toBe(409);
  expect(changedInput.json()).toMatchObject({ reportUrl: `/evals/${secondId}`, detail: expect.stringContaining('dataset changed') });
  expect(await workflow.schedule()).toBeUndefined();
});
