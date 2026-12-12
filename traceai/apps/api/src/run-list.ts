import { db, workflowRuns, workflows } from '@traceai/db';
import { and, desc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { createClickHouseReader, type ClickHouseConnection } from './clickhouse';

const runLimit = 50;
const uuid = z.uuid();
const timestamp = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const nonNegative = z.string().trim().min(1).transform(Number).pipe(z.number().nonnegative());
const filtersSchema = z.strictObject({
  workflowId: uuid.optional(),
  status: z.enum(['queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'timed_out']).optional(),
  from: timestamp.optional(),
  to: timestamp.optional(),
  minCost: nonNegative.optional(),
  maxCost: nonNegative.optional(),
  minDurationMs: nonNegative.optional(),
  maxDurationMs: nonNegative.optional(),
}).superRefine((filters, ctx) => {
  if (filters.from && filters.to && filters.from >= filters.to) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'The end date must be later than the start date.' });
  }
  if (filters.minCost !== undefined && filters.maxCost !== undefined && filters.minCost > filters.maxCost) {
    ctx.addIssue({ code: 'custom', path: ['maxCost'], message: 'Maximum cost must be at least the minimum cost.' });
  }
  if (filters.minDurationMs !== undefined && filters.maxDurationMs !== undefined &&
    filters.minDurationMs > filters.maxDurationMs) {
    ctx.addIssue({ code: 'custom', path: ['maxDurationMs'], message: 'Maximum duration must be at least the minimum duration.' });
  }
});
type RunFilters = z.output<typeof filtersSchema>;

export async function readWorkspaceRuns(workspaceId: string, filters: RunFilters, runIds?: string[]) {
  if (runIds?.length === 0) return [];
  const duration = sql<number | null>`CASE WHEN ${workflowRuns.finishedAt} IS NOT NULL THEN
    greatest(0, extract(epoch FROM (${workflowRuns.finishedAt} -
      coalesce(${workflowRuns.startedAt}, ${workflowRuns.createdAt}))) * 1000)::double precision END`;
  return db.select({
    id: workflowRuns.id,
    workflowId: workflows.id,
    workflowName: workflows.name,
    status: workflowRuns.status,
    createdAt: workflowRuns.createdAt,
    durationMs: duration,
  }).from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(and(
      eq(workflows.workspaceId, workspaceId),
      filters.workflowId ? eq(workflows.id, filters.workflowId) : undefined,
      filters.status ? eq(workflowRuns.status, filters.status) : undefined,
      filters.from ? gte(workflowRuns.createdAt, filters.from) : undefined,
      filters.to ? lt(workflowRuns.createdAt, filters.to) : undefined,
      filters.minDurationMs !== undefined ? gte(duration, filters.minDurationMs) : undefined,
      filters.maxDurationMs !== undefined ? lte(duration, filters.maxDurationMs) : undefined,
      runIds ? inArray(workflowRuns.id, runIds) : undefined,
    ))
    .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id))
    .limit(runLimit + 1);
}

type CostFilter = Pick<RunFilters, 'workflowId' | 'minCost' | 'maxCost'>;
type CostScope = { runIds: string[] } | CostFilter;
const costRow = z.object({ run_id: uuid, cost_usd: z.number().nonnegative() });

export function createRunCostReader(connection: ClickHouseConnection) {
  const read = createClickHouseReader(connection);
  return async (workspaceId: string, scope: CostScope): Promise<Map<string, number>> => {
    const parameters: Record<string, string> = { workspace: workspaceId };
    const where = ['workspace_id = {workspace:UUID}', "span_kind = 'llm'", 'isNotNull(run_id)', 'isNotNull(cost_usd)'];
    const having: string[] = [];
    if ('runIds' in scope) {
      if (!scope.runIds.length) return new Map();
      where.push('run_id IN {run_ids:Array(UUID)}');
      parameters.run_ids = `[${scope.runIds.map((id) => `'${id}'`).join(',')}]`;
    } else {
      if (scope.workflowId) {
        where.push('workflow_id = {workflow:UUID}');
        parameters.workflow = scope.workflowId;
      }
      if (scope.minCost !== undefined) {
        having.push('cost_usd >= {min_cost:Float64}');
        parameters.min_cost = String(scope.minCost);
      }
      if (scope.maxCost !== undefined) {
        having.push('cost_usd <= {max_cost:Float64}');
        parameters.max_cost = String(scope.maxCost);
      }
    }

    // A writer retry can store the same span twice. Count its recorded cost once per run.
    const rows = await read(`SELECT run_id, sum(span_cost) AS cost_usd
      FROM (
        SELECT run_id, span_id, max(cost_usd) AS span_cost
        FROM spans
        WHERE ${where.join(' AND ')}
        GROUP BY run_id, span_id
      )
      GROUP BY run_id
      ${having.length ? 'HAVING ' + having.join(' AND ') : ''}
      FORMAT JSONEachRow`, parameters);
    return new Map(rows.map((row) => {
      const { run_id, cost_usd } = costRow.parse(row);
      return [run_id, cost_usd];
    }));
  };
}

type Options = {
  requireWorkspaceRole: (userId: string, workspaceId: string, roles: string[]) => Promise<{ role: string } | null>;
  readRuns: typeof readWorkspaceRuns;
  readCosts: ReturnType<typeof createRunCostReader>;
  sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) => FastifyReply;
};

export const workspaceRunListRoutes: FastifyPluginAsync<Options> = async (app, options) => {
  app.get<{ Params: { workspaceId: string } }>('/api/v1/workspaces/:workspaceId/runs', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      await request.jwtVerify();
    } catch {
      return options.sendProblem(reply, 401, 'Unauthorized.', request.url);
    }
    const workspaceId = uuid.safeParse(request.params.workspaceId);
    if (!workspaceId.success) return options.sendProblem(reply, 400, 'Invalid workspace ID.', request.url);
    const id = workspaceId.data;
    const membership = await options.requireWorkspaceRole(request.user.sub, id, ['owner', 'member']);
    if (!membership) return options.sendProblem(reply, 404, 'Workspace not found.', request.url);
    const parsed = filtersSchema.safeParse(request.query);
    if (!parsed.success) {
      return options.sendProblem(reply, 400, parsed.error.issues[0]?.message ?? 'Invalid run filters.', request.url);
    }
    const filters = parsed.data;
    const hasCostFilter = filters.minCost !== undefined || filters.maxCost !== undefined;
    let costs = new Map<string, number>();
    let costsAvailable = true;
    if (hasCostFilter) {
      try {
        costs = await options.readCosts(id, filters);
      } catch {
        request.log.warn('Run cost filter query failed.');
        return options.sendProblem(reply, 503, 'Run cost filtering is temporarily unavailable.', request.url);
      }
    }
    const rows = await options.readRuns(id, filters, hasCostFilter ? [...costs.keys()] : undefined);
    const visible = rows.slice(0, runLimit);
    if (!hasCostFilter && visible.length) {
      try {
        costs = await options.readCosts(id, { runIds: visible.map(({ id }) => id) });
      } catch {
        request.log.warn('Run cost lookup failed.');
        costsAvailable = false;
      }
    }
    return {
      runs: visible.map((run) => ({ ...run, costUsd: costs.get(run.id) ?? null })),
      hasMore: rows.length > runLimit,
      costsAvailable,
    };
  });
};
