import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { createClickHouseReader, type ClickHouseConnection } from '@traceai/clickhouse';

const durationQuantiles = 'quantilesTDigestMerge(0.5, 0.95, 0.99)(duration_quantiles)';
const p50 = `${durationQuantiles}[1]`;
const p95 = `${durationQuantiles}[2]`;
const p99 = `${durationQuantiles}[3]`;
const durations = ['duration_quantiles'] as const;

const metricDefinitions = {
  runs: { source: 'run', value: 'sum(runs)', columns: ['runs'] },
  failed_runs: { source: 'run', value: 'sum(errors)', columns: ['errors'] },
  success_rate: { source: 'run', value: 'sum(successes) / nullIf(sum(runs), 0)', columns: ['successes', 'runs'] },
  p50: { source: 'run', value: p50, columns: durations },
  p95: { source: 'run', value: p95, columns: durations },
  p99: { source: 'run', value: p99, columns: durations },
  step_calls: { source: 'step', value: 'sum(calls)', columns: ['calls'] },
  step_errors: { source: 'step', value: 'sum(errors)', columns: ['errors'] },
  step_p50: { source: 'step', value: p50, columns: durations },
  step_p95: { source: 'step', value: p95, columns: durations },
  step_p99: { source: 'step', value: p99, columns: durations },
  llm_calls: { source: 'llm', value: 'sum(calls)', columns: ['calls'] },
  llm_p50: { source: 'llm', value: p50, columns: durations },
  llm_p95: { source: 'llm', value: p95, columns: durations },
  llm_p99: { source: 'llm', value: p99, columns: durations },
  input_tokens: { source: 'llm', value: 'sum(input_tokens)', columns: ['input_tokens'] },
  output_tokens: { source: 'llm', value: 'sum(output_tokens)', columns: ['output_tokens'] },
  cost_usd: { source: 'llm', value: 'if(sum(priced_calls) > 0, sum(cost_usd), NULL)', columns: ['priced_calls', 'cost_usd'] },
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
const hourMs = 60 * 60 * 1_000;
const dayMs = 24 * hourMs;
const maxRangeMs = 30 * dayMs;
const coarseRangeMs = 7 * dayMs;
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
const runPercentiles: readonly MetricsQuery['metric'][] = ['p50', 'p95', 'p99'];
const runSummary: readonly MetricsQuery['metric'][] = ['runs', 'success_rate', ...runPercentiles];
const llmUsage: readonly MetricsQuery['metric'][] = ['input_tokens', 'output_tokens', 'cost_usd'];

const metricValueSchema = z.union([z.number(), z.string().regex(/^\d+$/), z.null()]);
const metricRowSchema = z.object({
  group_key: z.string().nullable(),
  workflow_id: z.uuid().nullable().optional(),
  provider: z.string().nullable().optional(),
  value: metricValueSchema,
});
const sharedMetricRowSchema = metricRowSchema.extend({ value: z.array(metricValueSchema) });
const stepRankRowSchema = metricRowSchema.omit({ value: true }).extend({
  errors: metricValueSchema,
  latency: metricValueSchema,
  error_rank: z.coerce.number().int().positive(),
  latency_rank: z.coerce.number().int().positive(),
});

type MetricPoint = {
  key: string | null;
  workflowId?: string | null;
  provider?: string | null;
  value: number | string | null;
};

type ReadMetrics = (workspaceId: string, query: MetricsQuery) => Promise<MetricPoint[]>;

function metricPoint(row: z.output<typeof metricRowSchema>): MetricPoint {
  const numericValue = Number(row.value);
  return {
    key: row.group_key,
    ...(row.workflow_id !== undefined && { workflowId: row.workflow_id }),
    ...(row.provider !== undefined && { provider: row.provider }),
    value: typeof row.value === 'string' && Number.isSafeInteger(numericValue) ? numericValue : row.value,
  };
}

type TimeInterval = [from: string, to: string];

function timeWindow(column: string, from: string, to: string) {
  return `${column} >= fromUnixTimestamp64Milli({${from}:Int64}, 'UTC')
    AND ${column} < fromUnixTimestamp64Milli({${to}:Int64}, 'UTC')`;
}

function timeWindows(column: string, intervals: TimeInterval[]) {
  return intervals.map(([from, to]) => `(${timeWindow(column, from, to)})`).join(' OR ');
}

function rollupBounds(from: number, to: number) {
  const hourFrom = Math.ceil(from / hourMs) * hourMs;
  const hourTo = Math.floor(to / hourMs) * hourMs;
  const fullHours = hourFrom < hourTo;
  const edges: TimeInterval[] = [];
  if (!fullHours) {
    edges.push(['from', 'to']);
  } else {
    if (from < hourFrom) edges.push(['from', 'hour_from']);
    if (hourTo < to) edges.push(['hour_to', 'to']);
  }
  const dayFrom = Math.ceil(from / dayMs) * dayMs;
  const dayTo = Math.floor(to / dayMs) * dayMs;
  return { hourFrom, hourTo, fullHours, dayFrom, dayTo, edges };
}

type RollupBounds = ReturnType<typeof rollupBounds>;
const rollupGroupColumns = {
  hour: 'metric_hour',
  day: 'metric_day',
  workflow: 'workflow_id',
  node: 'node_id',
  workflow_node: 'workflow_id, node_id',
  model: 'gen_ai_system, gen_ai_model',
} as const;

function rollupSource(
  table: string,
  grouping: keyof typeof rollupGroupColumns,
  columns: readonly string[],
  scope: string,
  bounds: RollupBounds,
) {
  const hour = 'toStartOfHour(minute)';
  const day = 'toStartOfDay(minute)';
  const groupColumns = rollupGroupColumns[grouping];
  const states = columns.map((column) => {
    const aggregate = column === 'duration_quantiles'
      ? 'quantilesTDigestMergeState(0.5, 0.95, 0.99)' : 'sum';
    return `${aggregate}(${column}) AS ${column}`;
  }).join(', ');
  function select(bucket: string, intervals: TimeInterval[]) {
    const dimensions = grouping === 'hour' ? `${hour} AS metric_hour`
      : grouping === 'day' ? `${bucket === hour ? `toStartOfDay(${hour})` : day} AS metric_day`
      : groupColumns;
    return `SELECT ${dimensions}, ${states} FROM ${table} WHERE ${scope}
      AND (${timeWindows(bucket, intervals)}) GROUP BY ${groupColumns}`;
  }
  // Use the coarsest buckets that fit completely inside the requested window.
  const reads = [];
  if (bounds.edges.length) reads.push(select('minute', bounds.edges));
  if (grouping === 'hour') {
    reads.push(select(hour, [['hour_from', 'hour_to']]));
  } else {
    reads.push(select(day, [['day_from', 'day_to']]));
    const hours: TimeInterval[] = [];
    if (bounds.hourFrom < bounds.dayFrom) hours.push(['hour_from', 'day_from']);
    if (bounds.dayTo < bounds.hourTo) hours.push(['day_to', 'hour_to']);
    if (hours.length) reads.push(select(hour, hours));
  }
  return `(${reads.join('\n      UNION ALL\n      ')})`;
}

function nodeCostSource(scope: string, hours: RollupBounds) {
  const select = 'SELECT node_id, workflow_id, cost_usd FROM node_cost_metrics';
  const reads = [];
  if (hours.edges.length) {
    reads.push(`${select} WHERE ${scope} AND bucket_minutes = 1 AND (${timeWindows('bucket', hours.edges)})`);
  }
  if (hours.fullHours) {
    reads.unshift(`${select} WHERE ${scope} AND bucket_minutes = 60 AND ${timeWindow('bucket', 'hour_from', 'hour_to')}`);
  }
  return `(${reads.join('\n      UNION ALL\n      ')})`;
}

function stepRankQuery(rows: string) {
  return `SELECT group_key, workflow_id, errors, latency,
      row_number() OVER (ORDER BY errors DESC, group_key ASC, workflow_id ASC) AS error_rank,
      row_number() OVER (ORDER BY latency DESC, group_key ASC, workflow_id ASC) AS latency_rank
    FROM (
      SELECT node_id AS group_key, workflow_id, sum(errors) AS errors, ${p95} AS latency
      FROM ${rows}
      GROUP BY workflow_id, group_key
    )
    QUALIFY (error_rank <= 10 AND errors > 0) OR latency_rank <= 10`;
}

// Dashboard panels issue their queries together, so cap per-query parallelism.
const rankingOrder = 'ORDER BY value DESC, group_key ASC, workflow_id ASC LIMIT 10';

export function createClickHouseMetricsReader(connection: ClickHouseConnection): ReadMetrics {
  const read = createClickHouseReader(connection);
  const pendingReads = new Map<string, ReturnType<typeof read>>();

  function readSharedMetrics(sql: string, parameters: Record<string, string>) {
    const key = JSON.stringify([sql, parameters]);
    const pending = pendingReads.get(key);
    if (pending) return pending;

    const result = read(sql, parameters).finally(() => {
      pendingReads.delete(key);
    });
    pendingReads.set(key, result);
    return result;
  }

  return async (workspaceId, query) => {
    // SQL expressions come only from the fixed metric and grouping definitions.
    const { source, value } = metricDefinitions[query.metric];
    const from = Date.parse(query.from);
    const to = Date.parse(query.to);
    const bounds = rollupBounds(from, to);
    const rollupGroup = query.groupBy !== 'minute' && to - from >= coarseRangeMs ? query.groupBy : undefined;
    const ranking = query.groupBy === 'workflow_node';
    const nodeCost = ranking && query.metric === 'cost_usd';
    const sharedStepRanks = rollupGroup === 'workflow_node' && !nodeCost;
    const sharedMetrics = rollupGroup && runSummary.includes(query.metric) ? runSummary
      : rollupGroup && !ranking && llmUsage.includes(query.metric) ? llmUsage
      : runPercentiles.includes(query.metric) ? runPercentiles
      : undefined;
    const valueExpression = sharedMetrics === runPercentiles ? durationQuantiles
      : sharedMetrics ? `tuple(${sharedMetrics.map((metric) => metricDefinitions[metric].value).join(', ')})`
      : value;
    const table = source === 'run' ? 'run_metrics_1m' : 'step_metrics_1m';
    const provider = query.groupBy === 'model' ? ", nullIf(gen_ai_system, '') AS provider" : '';
    const groupBy = provider ? 'group_key, provider' : 'group_key';
    const group = rollupGroup === 'day' || rollupGroup === 'hour' ? rollupGroupColumns[rollupGroup]
      : groups[query.groupBy];
    const timeBucket = query.groupBy === 'minute' || query.groupBy === 'hour' || query.groupBy === 'day';
    const groupKey = timeBucket ? `formatDateTime(${group}, '%Y-%m-%dT%H:%i:%SZ', 'UTC')` : group;
    const scope = `workspace_id = {workspace:UUID} AND mode = {mode:String}
      ${query.workflowId ? 'AND workflow_id = {workflow:UUID}' : ''}`;
    const metricScope = `${scope}${source === 'run' ? '' : ` AND span_kind = '${source}'`}
      ${ranking ? "AND node_id != ''" : ''}`;
    const columns = sharedStepRanks ? ['errors', 'duration_quantiles']
      : [...new Set((sharedMetrics ?? [query.metric]).flatMap((metric) => [...metricDefinitions[metric].columns]))];
    const metricRows = rollupGroup
      ? rollupSource(table, rollupGroup, columns, metricScope, bounds)
      : `(SELECT * FROM ${table} WHERE ${metricScope} AND ${timeWindow('minute', 'from', 'to')})`;
    const body = sharedStepRanks ? stepRankQuery(metricRows) : ranking
      ? `SELECT node_id AS group_key, workflow_id, ${nodeCost ? 'sum(cost_usd)' : value} AS value
      FROM ${nodeCost ? nodeCostSource(scope, bounds) : metricRows}
      ${query.metric === 'step_errors' ? 'WHERE errors > 0' : ''}
      GROUP BY workflow_id, group_key
      ${rankingOrder}`
      : `SELECT ${groupKey} AS group_key${provider}, ${valueExpression} AS value
      FROM ${metricRows}
      GROUP BY ${timeBucket ? group : groupBy}
      ORDER BY ${groupBy}`;

    const sql = `${body}
      SETTINGS max_threads = 1
      FORMAT JSONEachRow`;
    const parameters = {
      workspace: workspaceId,
      from: String(from),
      to: String(to),
      ...((rollupGroup || nodeCost) && bounds.fullHours && {
        hour_from: String(bounds.hourFrom),
        hour_to: String(bounds.hourTo),
      }),
      ...(rollupGroup && rollupGroup !== 'hour' && !nodeCost && {
        day_from: String(bounds.dayFrom),
        day_to: String(bounds.dayTo),
      }),
      mode: query.mode === 'external' ? '' : query.mode,
      ...(query.workflowId && { workflow: query.workflowId }),
    };
    const rows = await (sharedMetrics || sharedStepRanks ? readSharedMetrics(sql, parameters) : read(sql, parameters));
    if (sharedStepRanks) {
      const failures = query.metric === 'step_errors';
      return rows.map((data) => {
        const row = stepRankRowSchema.parse(data);
        return {
          row,
          rank: failures ? row.error_rank : row.latency_rank,
          value: failures ? row.errors : row.latency,
        };
      }).filter(({ rank, value }) => rank <= 10 && (!failures || Number(value) > 0))
        .sort((left, right) => left.rank - right.rank)
        .map(({ row, value }) => metricPoint({ ...row, value }));
    }

    const sharedIndex = sharedMetrics?.indexOf(query.metric) ?? -1;
    return rows.map((data) => {
      const row = sharedIndex < 0 ? metricRowSchema.parse(data) : sharedMetricRowSchema.parse(data);
      const value = Array.isArray(row.value) ? row.value[sharedIndex] ?? null : row.value;
      return metricPoint({ ...row, value });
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
