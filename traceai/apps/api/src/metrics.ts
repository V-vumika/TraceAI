import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';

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
  minute: "formatDateTime(minute, '%Y-%m-%dT%H:%i:%SZ', 'UTC')",
  hour: "formatDateTime(toStartOfHour(minute), '%Y-%m-%dT%H:%i:%SZ', 'UTC')",
  day: "formatDateTime(toStartOfDay(minute), '%Y-%m-%dT%H:%i:%SZ', 'UTC')",
  workflow: 'toString(workflow_id)',
  node: "nullIf(node_id, '')",
  model: "nullIf(gen_ai_model, '')",
} as const;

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
  if ((query.groupBy === 'node' && source !== 'step') || (query.groupBy === 'model' && source !== 'llm')) {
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
  provider: z.string().nullable().optional(),
  value: z.union([z.number(), z.string().regex(/^\d+$/), z.null()]),
});

type MetricPoint = {
  key: string | null;
  provider?: string | null;
  value: number | string | null;
};

type ReadMetrics = (workspaceId: string, query: MetricsQuery) => Promise<MetricPoint[]>;

export function createClickHouseMetricsReader({
  endpoint,
  user,
  password,
  database = 'traceai',
}: {
  endpoint: string;
  user: string;
  password: string;
  database?: string;
}): ReadMetrics {
  const url = new URL(endpoint);
  url.searchParams.set('database', database);
  url.searchParams.set('wait_end_of_query', '1');
  url.searchParams.set('max_execution_time', '5');
  url.searchParams.set('max_result_rows', '50000');
  url.searchParams.set('result_overflow_mode', 'throw');
  url.searchParams.set('output_format_json_quote_64bit_integers', '1');

  return async (workspaceId, query) => {
    const target = new URL(url);
    target.searchParams.set('param_workspace', workspaceId);
    target.searchParams.set('param_from', String(Date.parse(query.from)));
    target.searchParams.set('param_to', String(Date.parse(query.to)));
    target.searchParams.set('param_mode', query.mode === 'external' ? '' : query.mode);
    if (query.workflowId) target.searchParams.set('param_workflow', query.workflowId);

    // SQL expressions come only from the fixed metric and grouping definitions.
    const { source, value } = metricDefinitions[query.metric];
    const table = source === 'run' ? 'run_metrics_1m' : 'step_metrics_1m';
    const provider = query.groupBy === 'model' ? ", nullIf(gen_ai_system, '') AS provider" : '';
    const groupBy = provider ? 'group_key, provider' : 'group_key';
    const body = `SELECT ${groups[query.groupBy]} AS group_key${provider}, ${value} AS value
      FROM ${table}
      WHERE workspace_id = {workspace:UUID}
        AND minute >= fromUnixTimestamp64Milli({from:Int64}, 'UTC')
        AND minute < fromUnixTimestamp64Milli({to:Int64}, 'UTC')
        AND mode = {mode:String}
        ${query.workflowId ? 'AND workflow_id = {workflow:UUID}' : ''}
        ${source === 'run' ? '' : `AND span_kind = '${source}'`}
      GROUP BY ${groupBy}
      ORDER BY ${groupBy}
      FORMAT JSONEachRow`;

    const response = await fetch(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-ClickHouse-User': user,
        'X-ClickHouse-Key': password,
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('ClickHouse rejected the metrics query.');
    }

    const result = (await response.text()).trim();
    if (!result) return [];
    return result.split('\n').map((line) => {
      const row = metricRowSchema.parse(JSON.parse(line));
      const numericValue = Number(row.value);
      return {
        key: row.group_key,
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
