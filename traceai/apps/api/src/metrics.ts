import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { createClickHouseReader, type ClickHouseConnection } from './clickhouse';

const durationQuantiles = 'quantilesTDigestMerge(0.5, 0.95, 0.99)(duration_quantiles)';
const p50 = `${durationQuantiles}[1]`;
const p95 = `${durationQuantiles}[2]`;
const p99 = `${durationQuantiles}[3]`;

const metricDefinitions = {
  runs: { source: 'run', value: 'sum(runs)' },
  failed_runs: { source: 'run', value: 'sum(errors)' },
  success_rate: { source: 'run', value: 'sum(successes) / nullIf(sum(runs), 0)' },
  p50: { source: 'run', value: p50 },
  p95: { source: 'run', value: p95 },
  p99: { source: 'run', value: p99 },
  step_calls: { source: 'step', value: 'sum(calls)' },
  step_errors: { source: 'step', value: 'sum(errors)' },
  step_p50: { source: 'step', value: p50 },
  step_p95: { source: 'step', value: p95 },
  step_p99: { source: 'step', value: p99 },
  llm_calls: { source: 'llm', value: 'sum(calls)' },
  llm_p50: { source: 'llm', value: p50 },
  llm_p95: { source: 'llm', value: p95 },
  llm_p99: { source: 'llm', value: p99 },
  input_tokens: { source: 'llm', value: 'sum(input_tokens)' },
  output_tokens: { source: 'llm', value: 'sum(output_tokens)' },
  cost_usd: { source: 'llm', value: 'if(sum(priced_calls) > 0, sum(cost_usd), NULL)' },
} as const;

const groups = {
  minute: 'minute',
  hour: 'toStartOfHour(minute)',
  day: 'toStartOfDay(minute)',
  workflow: 'toString(workflow_id)',
  node: "nullIf(node_id, '')",
  workflow_node: "nullIf(node_id, '')",
  model: "nullIf(gen_ai_model, '')",
} as const;

const rankedNodeMetrics = new Set(['step_errors', 'step_p95', 'cost_usd']);
const maxRangeMs = 30 * 24 * 60 * 60 * 1_000;
const workspaceIdSchema = z.uuid();
const metricsQuerySchema = z.strictObject({
  metric: z.enum(Object.keys(metricDefinitions) as Array<keyof typeof metricDefinitions>).default('runs'),
  groupBy: z.enum(Object.keys(groups) as Array<keyof typeof groups>).default('day'),
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  workflowId: z.uuid().optional(),
  mode: z.enum(['production', 'test', 'external']).default('production'),
}).superRefine((query, ctx) => {
  const range = Date.parse(query.to) - Date.parse(query.from);
  if (!(range > 0 && range <= maxRangeMs)) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'Use an ordered time range of up to 30 days.' });
  }
  const { source } = metricDefinitions[query.metric];
  if ((query.groupBy === 'node' && source !== 'step') || (query.groupBy === 'model' && source !== 'llm')
    || (query.groupBy === 'workflow_node' && !rankedNodeMetrics.has(query.metric))) {
    ctx.addIssue({ code: 'custom', path: ['groupBy'], message: 'This metric does not support the selected grouping.' });
  }
}).transform(({ from, to, ...query }) => ({
  ...query,
  from: new Date(from).toISOString(),
  to: new Date(to).toISOString(),
}));

type MetricsQuery = z.output<typeof metricsQuerySchema>;

const metricRowSchema = z.object({
  group_key: z.string().nullable(),
  workflow_id: z.uuid().nullable().optional(),
  provider: z.string().nullable().optional(),
  value: z.union([z.number(), z.string().regex(/^\d+$/), z.null()]),
});

type MetricPoint = {
  key: string | null;
  workflowId?: string | null;
  provider?: string | null;
  value: number | string | null;
};

type ReadMetrics = (workspaceId: string, query: MetricsQuery) => Promise<MetricPoint[]>;

const fromTime = "fromUnixTimestamp64Milli({from:Int64}, 'UTC')";
const toTime = "fromUnixTimestamp64Milli({to:Int64}, 'UTC')";
// Dashboard panels issue their queries together, so cap per-query parallelism.
const queryOutput = 'SETTINGS max_threads = 2 FORMAT JSONEachRow';
const rankingOrder = 'ORDER BY value DESC, group_key ASC, workflow_id ASC LIMIT 10';

function nodeRankingQuery(query: MetricsQuery, scope: string) {
  if (query.metric !== 'cost_usd') {
    return `SELECT node_id AS group_key, workflow_id, ${metricDefinitions[query.metric].value} AS value
      FROM step_metrics_1m
      WHERE ${scope} AND minute >= ${fromTime} AND minute < ${toTime}
        AND span_kind = 'step' AND node_id != ''
      GROUP BY workflow_id, group_key
      ${query.metric === 'step_errors' ? 'HAVING value > 0' : ''}
      ${rankingOrder}`;
  }

  // Older LLM spans record the step's span ID as their parent. The parent can
  // start before the selected window, so only the calls use both time bounds.
  // Round the bounds up to the next minute when needed. Comparing start_time
  // directly lets ClickHouse use its time index and keeps the bucket semantics.
  return `WITH priced_calls AS (
      SELECT trace_id, span_id, parent_span_id, workflow_id, node_id, max(cost_usd) AS cost
      FROM spans
      WHERE ${scope} AND span_kind = 'llm' AND isNotNull(cost_usd)
        AND start_time >= toStartOfMinute(${fromTime} + INTERVAL 59999 MILLISECOND)
        AND start_time < toStartOfMinute(${toTime} + INTERVAL 59999 MILLISECOND)
      GROUP BY trace_id, span_id, parent_span_id, workflow_id, node_id
    ), parent_steps AS (
      SELECT trace_id, span_id, workflow_id, node_id
      FROM spans
      WHERE ${scope} AND span_kind = 'step' AND node_id != '' AND start_time < ${toTime}
    )
    SELECT coalesce(nullIf(call.node_id, ''), nullIf(parent.node_id, '')) AS group_key,
      call.workflow_id AS workflow_id, sum(call.cost) AS value
    FROM priced_calls AS call
    LEFT ANY JOIN parent_steps AS parent
      ON call.trace_id = parent.trace_id AND call.parent_span_id = parent.span_id
        AND isNotDistinctFrom(call.workflow_id, parent.workflow_id)
        AND call.node_id = ''
    GROUP BY call.workflow_id, group_key
    HAVING isNotNull(group_key)
    ${rankingOrder}`;
}

export function createClickHouseMetricsReader(connection: ClickHouseConnection): ReadMetrics {
  const read = createClickHouseReader(connection);

  return async (workspaceId, query) => {
    // SQL expressions come only from the fixed metric and grouping definitions.
    const { source, value } = metricDefinitions[query.metric];
    const table = source === 'run' ? 'run_metrics_1m' : 'step_metrics_1m';
    const provider = query.groupBy === 'model' ? ", nullIf(gen_ai_system, '') AS provider" : '';
    const groupBy = provider ? 'group_key, provider' : 'group_key';
    const group = groups[query.groupBy];
    const timeBucket = query.groupBy === 'minute' || query.groupBy === 'hour' || query.groupBy === 'day';
    const groupKey = timeBucket ? `formatDateTime(${group}, '%Y-%m-%dT%H:%i:%SZ', 'UTC')` : group;
    const scope = `workspace_id = {workspace:UUID} AND mode = {mode:String}
      ${query.workflowId ? 'AND workflow_id = {workflow:UUID}' : ''}`;
    const body = query.groupBy === 'workflow_node' ? nodeRankingQuery(query, scope) :
      `SELECT ${groupKey} AS group_key${provider}, ${value} AS value
      FROM ${table}
      WHERE ${scope}
        AND minute >= ${fromTime} AND minute < ${toTime}
        ${source === 'run' ? '' : `AND span_kind = '${source}'`}
      GROUP BY ${timeBucket ? group : groupBy}
      ORDER BY ${groupBy}`;

    const rows = await read(`${body}\n      ${queryOutput}`, {
      workspace: workspaceId,
      from: String(Date.parse(query.from)),
      to: String(Date.parse(query.to)),
      mode: query.mode === 'external' ? '' : query.mode,
      ...(query.workflowId && { workflow: query.workflowId }),
    });
    return rows.map((value) => {
      const row = metricRowSchema.parse(value);
      const numericValue = Number(row.value);
      return {
        key: row.group_key,
        ...(row.workflow_id !== undefined && { workflowId: row.workflow_id }),
        ...(row.provider !== undefined && { provider: row.provider }),
        value: typeof row.value === 'string' && Number.isSafeInteger(numericValue) ? numericValue : row.value,
      };
    });
  };
}

type Options = {
  requireWorkspaceRole: (userId: string, workspaceId: string, roles: string[]) => Promise<{ role: string } | null>;
  readMetrics: ReadMetrics;
  sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) => FastifyReply;
};

export const workspaceMetricsRoutes: FastifyPluginAsync<Options> = async (app, options) => {
  app.get<{ Params: { workspaceId: string } }>('/api/v1/workspaces/:workspaceId/metrics', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      await request.jwtVerify();
    } catch {
      return options.sendProblem(reply, 401, 'Unauthorized.', request.url);
    }

    const workspaceId = workspaceIdSchema.safeParse(request.params.workspaceId);
    if (!workspaceId.success) {
      return options.sendProblem(reply, 400, 'Invalid workspace ID.', request.url);
    }
    const membership = await options.requireWorkspaceRole(request.user.sub, workspaceId.data, ['owner', 'member']);
    if (!membership) {
      return options.sendProblem(reply, 404, 'Workspace not found.', request.url);
    }

    const query = metricsQuerySchema.safeParse(request.query);
    if (!query.success) {
      const detail = query.error.issues[0]?.message ?? 'Invalid metrics query.';
      return options.sendProblem(reply, 400, detail, request.url);
    }
    try {
      const points = await options.readMetrics(workspaceId.data, query.data);
      return { ...query.data, points };
    } catch {
      request.log.warn('Workspace metrics query failed.');
      return options.sendProblem(reply, 503, 'Workspace metrics are temporarily unavailable.', request.url);
    }
  });
};
