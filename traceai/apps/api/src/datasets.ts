import { isDeepStrictEqual } from 'node:util';
import { datasetItems, datasets, db, evalResults, evalRuns, memberships, workflowVersions, workflows, type RunTransaction } from '@traceai/db';
import { EvalScorerConfigError, GraphCompilationError, planEvalSteps, prepareEvalScorers } from '@traceai/engine';
import type { Graph } from '@traceai/nodes';
import { and, desc, eq, getTableColumns, inArray, isNotNull, sql } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { readDatasetSources } from './dataset-sources';
import { evalResultFields, readEvalComparisonItems, readEvalSummary } from './eval-report';
import { evalScorersSchema } from './eval-scorer-schema';

const workspaceRoles = ['owner', 'member'];
const uuid = z.uuid().transform((value) => value.toLowerCase());
const workspaceParams = z.object({ workspaceId: uuid });
const datasetParams = z.object({ datasetId: uuid });
const evalParams = z.object({ evalRunId: uuid });
const evalItemParams = evalParams.extend({ datasetItemId: uuid });
const itemParams = datasetParams.extend({ itemId: uuid });
const pageNumber = z.string().regex(/^\d+$/).transform(Number);
const pageQuery = z.strictObject({
  limit: pageNumber.pipe(z.int().min(1).max(100)).default(50),
  offset: pageNumber.pipe(z.int().min(0).max(2_147_483_647)).default(0),
});
const compareQuery = pageQuery.extend({ a: uuid, b: uuid });
const datasetBody = z.strictObject({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(1000).nullable().optional(),
  targetWorkflowId: uuid.nullable().optional(),
});
const datasetPatch = datasetBody.partial().refine((value) => Object.keys(value).length > 0);
const itemBody = z.strictObject({
  input: z.json(),
  expectedOutput: z.json().optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(30).optional(),
});
const itemPatch = itemBody.partial().extend({
  clearExpectedOutput: z.literal(true).optional(),
}).refine(
  (value) => Object.keys(value).length > 0 && !(value.clearExpectedOutput && value.expectedOutput !== undefined),
);
const fileImportBody = z.strictObject({ items: z.array(itemBody).min(1).max(500) });
const sourceIds = z.array(uuid).min(1).max(100);
const importOptions = { markExpected: z.boolean().default(false) };
const importBody = z.union([
  z.strictObject({ runIds: sourceIds, ...importOptions }),
  z.strictObject({ stepIds: sourceIds, ...importOptions }),
]);
const evalBody = z.strictObject({
  target: z.strictObject({ versionId: uuid, nodeId: z.string().trim().min(1).max(255).optional() }),
  concurrency: z.int().min(1).max(20).default(1),
  scorers: evalScorersSchema.default([]),
});
const itemFields = {
  ...getTableColumns(datasetItems),
  hasActualOutput: isNotNull(datasetItems.actualOutput),
  hasExpectedOutput: isNotNull(datasetItems.expectedOutput),
};

type Options = {
  requireWorkspaceRole: (
    userId: string, workspaceId: string, allowedRoles: string[],
  ) => Promise<{ role: string } | null>;
  sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) => FastifyReply;
};

function memberWorkspaces(userId: string) {
  return db.select({ id: memberships.workspaceId }).from(memberships).where(and(
    eq(memberships.userId, userId), inArray(memberships.role, workspaceRoles),
  ));
}

function datasetScope(datasetId: string, userId: string) {
  return and(eq(datasets.id, datasetId), inArray(datasets.workspaceId, memberWorkspaces(userId)));
}

function readEvaluations(tx: RunTransaction, ids: string[], userId: string) {
  return tx.select({
    evalRun: getTableColumns(evalRuns), datasetName: datasets.name,
    workflowName: workflows.name, versionNumber: workflowVersions.version,
  }).from(evalRuns)
    .innerJoin(datasets, eq(datasets.id, evalRuns.datasetId))
    .innerJoin(workflows, eq(workflows.id, evalRuns.workflowId))
    .innerJoin(workflowVersions, eq(workflowVersions.id, evalRuns.versionId))
    .where(and(inArray(evalRuns.id, ids), inArray(evalRuns.workspaceId, memberWorkspaces(userId))));
}

function itemScope(datasetId: string, userId: string, itemId?: string) {
  return and(
    eq(datasetItems.datasetId, datasetId),
    itemId ? eq(datasetItems.id, itemId) : undefined,
    inArray(datasetItems.datasetId, db.select({ id: datasets.id }).from(datasets).where(datasetScope(datasetId, userId))),
  );
}

// Preserve JSON null as a value. SQL NULL means an output is absent.
function jsonColumn(value: unknown) {
  return value === null ? sql`'null'::jsonb` : value;
}

function itemValues(datasetId: string, { input, expectedOutput, tags }: z.infer<typeof itemBody>) {
  return {
    datasetId,
    input: jsonColumn(input),
    expectedOutput: expectedOutput === undefined ? undefined : jsonColumn(expectedOutput),
    tags,
  };
}

export const datasetRoutes: FastifyPluginAsync<Options> = async (app, { requireWorkspaceRole, sendProblem }) => {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      await request.jwtVerify();
    } catch {
      return sendProblem(reply, 401, 'Unauthorized.', request.url);
    }
  });

  async function workspaceAccess(request: FastifyRequest, reply: FastifyReply) {
    const params = workspaceParams.safeParse(request.params);
    if (!params.success) {
      sendProblem(reply, 400, 'Invalid workspace ID.', request.url);
      return;
    }
    const { workspaceId } = params.data;
    if (!await requireWorkspaceRole(request.user.sub, workspaceId, workspaceRoles)) {
      sendProblem(reply, 404, 'Workspace not found.', request.url);
      return;
    }
    return workspaceId;
  }

  async function saveDataset(
    query: PromiseLike<(typeof datasets.$inferSelect)[]>,
    request: FastifyRequest,
    reply: FastifyReply,
    status: 200 | 201,
  ) {
    try {
      const [dataset] = await query;
      if (dataset) return reply.code(status).send({ dataset });
      if (status === 200) return sendProblem(reply, 404, 'Dataset not found.', request.url);
      throw new Error('Dataset insert returned no row.');
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause && typeof cause === 'object' && 'constraint_name' in cause &&
        cause.constraint_name === 'datasets_workspace_workflow_fk') {
        return sendProblem(reply, 404, 'Workflow not found in this workspace.', request.url);
      }
      throw error;
    }
  }

  const datasetsPath = '/api/v1/workspaces/:workspaceId/datasets';
  const datasetPath = '/api/v1/datasets/:datasetId';
  const itemsPath = `${datasetPath}/items`;
  const itemPath = `${itemsPath}/:itemId`;
  const evalPath = '/api/v1/evals/:evalRunId';

  app.post(`${datasetPath}/evals`, async (request, reply) => {
    const params = datasetParams.safeParse(request.params);
    const body = evalBody.safeParse(request.body);
    if (!params.success || !body.success) return sendProblem(reply, 400,
      'Choose a workflow version, optional node, and concurrency between 1 and 20.', request.url);
    const { datasetId } = params.data;
    const { target: { versionId, nodeId }, concurrency, scorers } = body.data;
    const outcome = await db.transaction(async (tx) => {
      const [dataset] = await tx.select({ workspaceId: datasets.workspaceId }).from(datasets)
        .where(datasetScope(datasetId, request.user.sub)).for('key share');
      if (!dataset) return { kind: 'missing-dataset' } as const;
      const [version] = await tx.select({ workflowId: workflows.id, definition: workflowVersions.definition })
        .from(workflowVersions).innerJoin(workflows, eq(workflowVersions.workflowId, workflows.id))
        .where(and(eq(workflowVersions.id, versionId), eq(workflows.workspaceId, dataset.workspaceId),
          isNotNull(workflowVersions.version)));
      if (!version) return { kind: 'missing-version' } as const;
      try {
        if (!planEvalSteps(version.definition as Graph, nodeId ?? null).length) return { kind: 'invalid-target' } as const;
        prepareEvalScorers(scorers);
      } catch (error) {
        if (error instanceof GraphCompilationError) return { kind: 'invalid-target' } as const;
        if (error instanceof EvalScorerConfigError) return { kind: 'invalid-scorer', detail: error.message } as const;
        throw error;
      }
      const [evaluation] = await tx.insert(evalRuns).values({
        workspaceId: dataset.workspaceId, datasetId, workflowId: version.workflowId, versionId,
        targetType: nodeId ? 'node' : 'workflow_version', nodeId, concurrency, scorers,
      }).returning();
      if (!evaluation) throw new Error('Failed to create evaluation.');
      const [snapshot] = await tx.execute<{ count: number }>(sql`
        WITH items AS (
          INSERT INTO ${evalResults} (eval_run_id, dataset_id, dataset_item_id, input, expected_output)
          SELECT ${evaluation.id}::uuid, ${datasetItems.datasetId}, ${datasetItems.id},
            ${datasetItems.input}, ${datasetItems.expectedOutput}
          FROM ${datasetItems} WHERE ${datasetItems.datasetId} = ${datasetId}::uuid
          FOR KEY SHARE
          RETURNING 1
        ) SELECT count(*)::int AS count FROM items
      `);
      const itemCount = snapshot?.count ?? 0;
      if (itemCount === 0) {
        await tx.delete(evalRuns).where(eq(evalRuns.id, evaluation.id));
        return { kind: 'empty' } as const;
      }
      return { kind: 'created', evaluation, itemCount } as const;
    });
    switch (outcome.kind) {
      case 'missing-dataset': return sendProblem(reply, 404, 'Dataset not found.', request.url);
      case 'missing-version': return sendProblem(reply, 404, 'Published version not found in this workspace.', request.url);
      case 'invalid-target': return sendProblem(reply, 422, 'The target is missing or its workflow cannot run.', request.url);
      case 'invalid-scorer': return sendProblem(reply, 400, outcome.detail, request.url);
      case 'empty': return sendProblem(reply, 422, 'Add an item before starting an evaluation.', request.url);
      case 'created': return reply.code(202).send({ evalRun: outcome.evaluation, itemCount: outcome.itemCount });
    }
  });

  app.get(`${datasetPath}/evals`, async (request, reply) => {
    const params = datasetParams.safeParse(request.params);
    const page = pageQuery.safeParse(request.query);
    if (!params.success || !page.success) return sendProblem(reply, 400, 'Invalid dataset ID or pagination.', request.url);
    const { datasetId } = params.data;
    const { limit, offset } = page.data;
    const [dataset] = await db.select({ id: datasets.id }).from(datasets).where(datasetScope(datasetId, request.user.sub));
    if (!dataset) return sendProblem(reply, 404, 'Dataset not found.', request.url);
    const rows = await db.select({
      id: evalRuns.id, status: evalRuns.status, createdAt: evalRuns.createdAt, nodeId: evalRuns.nodeId,
      versionNumber: workflowVersions.version, workflowName: workflows.name,
    }).from(evalRuns)
      .innerJoin(workflows, eq(workflows.id, evalRuns.workflowId))
      .innerJoin(workflowVersions, eq(workflowVersions.id, evalRuns.versionId))
      .where(and(eq(evalRuns.datasetId, datasetId), inArray(evalRuns.workspaceId, memberWorkspaces(request.user.sub))))
      .orderBy(desc(evalRuns.createdAt), desc(evalRuns.id)).limit(limit + 1).offset(offset);
    return { evalRuns: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
  });

  app.get('/api/v1/evals/compare', async (request, reply) => {
    const query = compareQuery.safeParse(request.query);
    if (!query.success || query.data.a === query.data.b) {
      return sendProblem(reply, 400, 'Choose two distinct evaluation IDs and valid pagination.', request.url);
    }
    const { a, b, limit, offset } = query.data;
    const comparison = await db.transaction(async (tx) => {
      const evaluations = await readEvaluations(tx, [a, b], request.user.sub);
      const baseline = evaluations.find(({ evalRun }) => evalRun.id === a);
      const candidate = evaluations.find(({ evalRun }) => evalRun.id === b);
      if (!baseline || !candidate) return { kind: 'missing' } as const;
      if (baseline.evalRun.datasetId !== candidate.evalRun.datasetId) return { kind: 'different-datasets' } as const;

      const sameScorers = isDeepStrictEqual(baseline.evalRun.scorers, candidate.evalRun.scorers);
      const baselineSummary = await readEvalSummary(tx, a);
      const candidateSummary = await readEvalSummary(tx, b);
      const items = await readEvalComparisonItems(tx, a, b, sameScorers, limit, offset);
      return { kind: 'comparison', data: {
        baseline: { ...baseline, summary: baselineSummary }, candidate: { ...candidate, summary: candidateSummary },
        sameScorers, ...items,
      } } as const;
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    switch (comparison.kind) {
      case 'missing': return sendProblem(reply, 404, 'Evaluation not found.', request.url);
      case 'different-datasets': return sendProblem(reply, 409, 'Select evaluations from the same dataset.', request.url);
      case 'comparison': return comparison.data;
    }
  });

  app.get(evalPath, async (request, reply) => {
    const params = evalParams.safeParse(request.params);
    const page = pageQuery.safeParse(request.query);
    if (!params.success || !page.success) return sendProblem(reply, 400, 'Invalid evaluation ID or pagination.', request.url);
    const { evalRunId } = params.data;
    const { limit, offset } = page.data;
    const report = await db.transaction(async (tx) => {
      const [evaluation] = await readEvaluations(tx, [evalRunId], request.user.sub);
      if (!evaluation) return;
      const summary = await readEvalSummary(tx, evalRunId);
      const results = await tx.select({
        ...evalResultFields,
        inputPreview: sql<string>`left(${evalResults.input}::text, 180)`,
      }).from(evalResults).where(eq(evalResults.evalRunId, evalRunId))
        .orderBy(evalResults.datasetItemId).limit(limit + 1).offset(offset);
      return { ...evaluation, summary, results: results.slice(0, limit), nextOffset: results.length > limit ? offset + limit : null };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    return report ?? sendProblem(reply, 404, 'Evaluation not found.', request.url);
  });

  app.get(`${evalPath}/items/:datasetItemId`, async (request, reply) => {
    const params = evalItemParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid evaluation or item ID.', request.url);
    const { evalRunId, datasetItemId } = params.data;
    const [item] = await db.select({
      input: evalResults.input, output: evalResults.output, hasOutput: isNotNull(evalResults.output),
      expectedOutput: evalResults.expectedOutput, hasExpectedOutput: isNotNull(evalResults.expectedOutput),
    }).from(evalResults).innerJoin(evalRuns, eq(evalRuns.id, evalResults.evalRunId)).where(and(
      eq(evalResults.evalRunId, evalRunId), eq(evalResults.datasetItemId, datasetItemId),
      inArray(evalRuns.workspaceId, memberWorkspaces(request.user.sub)),
    ));
    return item ?? sendProblem(reply, 404, 'Evaluation item not found.', request.url);
  });

  app.get(datasetsPath, async (request, reply) => {
    const workspaceId = await workspaceAccess(request, reply);
    if (!workspaceId) return reply;
    const page = pageQuery.safeParse(request.query);
    if (!page.success) return sendProblem(reply, 400, 'Invalid pagination.', request.url);
    const { limit, offset } = page.data;
    const rows = await db.select().from(datasets).where(eq(datasets.workspaceId, workspaceId))
      .orderBy(desc(datasets.createdAt), desc(datasets.id)).limit(limit + 1).offset(offset);
    return { datasets: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
  });

  app.post(datasetsPath, async (request, reply) => {
    const workspaceId = await workspaceAccess(request, reply);
    if (!workspaceId) return reply;
    const body = datasetBody.safeParse(request.body);
    if (!body.success) return sendProblem(reply, 400, 'Invalid dataset settings.', request.url);
    return saveDataset(db.insert(datasets).values({ ...body.data, workspaceId }).returning(), request, reply, 201);
  });

  app.get(datasetPath, async (request, reply) => {
    const params = datasetParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid dataset ID.', request.url);
    const [dataset] = await db.select().from(datasets).where(datasetScope(params.data.datasetId, request.user.sub));
    if (!dataset) return sendProblem(reply, 404, 'Dataset not found.', request.url);
    return { dataset };
  });

  app.patch(datasetPath, async (request, reply) => {
    const params = datasetParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid dataset ID.', request.url);
    const body = datasetPatch.safeParse(request.body);
    if (!body.success) return sendProblem(reply, 400, 'Send at least one valid dataset setting.', request.url);
    const query = db.update(datasets).set({ ...body.data, updatedAt: new Date() })
      .where(datasetScope(params.data.datasetId, request.user.sub)).returning();
    return saveDataset(query, request, reply, 200);
  });

  app.delete(datasetPath, async (request, reply) => {
    const params = datasetParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid dataset ID.', request.url);
    try {
      const [deleted] = await db.delete(datasets).where(datasetScope(params.data.datasetId, request.user.sub))
        .returning({ id: datasets.id });
      if (!deleted) return sendProblem(reply, 404, 'Dataset not found.', request.url);
      return reply.code(204).send();
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause && typeof cause === 'object' && 'constraint_name' in cause &&
        cause.constraint_name === 'publish_gates_workspace_dataset_fk') {
        return sendProblem(reply, 409, 'A publish gate uses this dataset. Change or remove the gate before deleting it.', request.url);
      }
      throw error;
    }
  });

  app.get(itemsPath, async (request, reply) => {
    const params = datasetParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid dataset ID.', request.url);
    const { datasetId } = params.data;
    const page = pageQuery.safeParse(request.query);
    if (!page.success) return sendProblem(reply, 400, 'Invalid pagination.', request.url);
    const [dataset] = await db.select({ id: datasets.id }).from(datasets).where(datasetScope(datasetId, request.user.sub));
    if (!dataset) return sendProblem(reply, 404, 'Dataset not found.', request.url);
    const { limit, offset } = page.data;
    const rows = await db.select(itemFields).from(datasetItems).where(itemScope(datasetId, request.user.sub))
      .orderBy(desc(datasetItems.createdAt), desc(datasetItems.id)).limit(limit + 1).offset(offset);
    return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
  });

  app.post(itemsPath, async (request, reply) => {
    const params = datasetParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid dataset ID.', request.url);
    const body = itemBody.safeParse(request.body);
    if (!body.success) return sendProblem(reply, 400, 'A valid JSON input and optional expected output and tags are required.', request.url);
    const { datasetId } = params.data;
    const item = await db.transaction(async (tx) => {
      const [dataset] = await tx.select({ id: datasets.id }).from(datasets)
        .where(datasetScope(datasetId, request.user.sub)).for('key share');
      if (!dataset) return;
      const [created] = await tx.insert(datasetItems).values(itemValues(datasetId, body.data)).returning(itemFields);
      if (!created) throw new Error('Dataset item insert returned no row.');
      return created;
    });
    if (!item) return sendProblem(reply, 404, 'Dataset not found.', request.url);
    return reply.code(201).send({ item });
  });

  app.post(`${itemsPath}/import`, { bodyLimit: 1_048_576 }, async (request, reply) => {
    const params = datasetParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid dataset ID.', request.url);
    const body = fileImportBody.safeParse(request.body);
    if (!body.success) {
      const index = body.error.issues[0]?.path[1];
      const detail = typeof index === 'number'
        ? `Item ${index + 1} must have a JSON input and valid optional expected output and tags.`
        : 'Send 1 to 500 items to import.';
      return sendProblem(reply, 400, detail, request.url);
    }
    const { datasetId } = params.data;
    const imported = await db.transaction(async (tx) => {
      const [dataset] = await tx.select({ id: datasets.id }).from(datasets)
        .where(datasetScope(datasetId, request.user.sub)).for('key share');
      if (!dataset) return;
      await tx.insert(datasetItems).values(body.data.items.map((item) => itemValues(datasetId, item)));
      return body.data.items.length;
    });
    if (imported === undefined) return sendProblem(reply, 404, 'Dataset not found.', request.url);
    return reply.code(201).send({ imported });
  });

  app.post(`${itemsPath}/from-runs`, async (request, reply) => {
    const params = datasetParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid dataset ID.', request.url);
    const body = importBody.safeParse(request.body);
    if (!body.success) return sendProblem(reply, 400, 'Send up to 100 run IDs or step IDs and an optional markExpected flag.', request.url);
    const { datasetId } = params.data;
    const { markExpected } = body.data;
    const result = await db.transaction(async (tx) => {
      const [dataset] = await tx.select({ workspaceId: datasets.workspaceId }).from(datasets)
        .where(datasetScope(datasetId, request.user.sub)).for('key share');
      if (!dataset) return { status: 'dataset-missing' } as const;
      const imported = await readDatasetSources(tx, dataset.workspaceId, body.data);
      if (imported.status !== 'ready') return imported;
      if (markExpected && imported.sources.some((source) => !source.hasOutput)) {
        return { status: 'output-missing' } as const;
      }
      const items = await tx.insert(datasetItems).values(imported.sources.map((source) => ({
        datasetId,
        sourceRunId: source.sourceRunId,
        sourceStepId: source.sourceStepId,
        input: jsonColumn(source.input),
        actualOutput: source.hasOutput ? jsonColumn(source.output) : undefined,
        expectedOutput: markExpected ? jsonColumn(source.output) : undefined,
      }))).returning(itemFields);
      return { status: 'created', items } as const;
    });
    switch (result.status) {
      case 'dataset-missing': return sendProblem(reply, 404, 'Dataset not found.', request.url);
      case 'missing': return sendProblem(reply, 404, 'Run or step not found in this workspace.', request.url);
      case 'unavailable': return sendProblem(reply, 422, 'Choose finished runs or steps with saved inputs.', request.url);
      case 'output-missing': return sendProblem(reply, 422, 'A selected run or step has no recorded output to use as an expectation.', request.url);
      case 'created': return reply.code(201).send({ items: result.items });
    }
  });

  app.get(itemPath, async (request, reply) => {
    const params = itemParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid dataset or item ID.', request.url);
    const { datasetId, itemId } = params.data;
    const [item] = await db.select(itemFields).from(datasetItems).where(itemScope(datasetId, request.user.sub, itemId));
    if (!item) return sendProblem(reply, 404, 'Dataset item not found.', request.url);
    return { item };
  });

  app.patch(itemPath, async (request, reply) => {
    const params = itemParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid dataset or item ID.', request.url);
    const body = itemPatch.safeParse(request.body);
    if (!body.success) return sendProblem(reply, 400, 'Send valid item changes. Set or clear the expected output in a single operation.', request.url);
    const { datasetId, itemId } = params.data;
    const { input, expectedOutput, clearExpectedOutput, tags } = body.data;
    const [item] = await db.update(datasetItems).set({
      input: input === undefined ? undefined : jsonColumn(input),
      expectedOutput: clearExpectedOutput ? null : expectedOutput === undefined ? undefined : jsonColumn(expectedOutput),
      tags,
      updatedAt: new Date(),
    }).where(itemScope(datasetId, request.user.sub, itemId)).returning(itemFields);
    if (!item) return sendProblem(reply, 404, 'Dataset item not found.', request.url);
    return { item };
  });

  app.delete(itemPath, async (request, reply) => {
    const params = itemParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, 'Invalid dataset or item ID.', request.url);
    const { datasetId, itemId } = params.data;
    const [deleted] = await db.delete(datasetItems).where(itemScope(datasetId, request.user.sub, itemId))
      .returning({ id: datasetItems.id });
    if (!deleted) return sendProblem(reply, 404, 'Dataset item not found.', request.url);
    return reply.code(204).send();
  });
};
