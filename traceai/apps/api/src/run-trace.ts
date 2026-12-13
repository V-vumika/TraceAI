import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { createClickHouseReader, type ClickHouseConnection } from './clickhouse';
import type { readRunTraceScope } from './runs';

const spanId = z.string().regex(/^[0-9a-f]{16}$/);
const timestamp = z.iso.datetime({ precision: 6 });
const span = z.object({
  spanId,
  parentSpanId: spanId.nullable(),
  nodeId: z.string().nullable(),
  nodeType: z.string().nullable(),
  name: z.string(),
  kind: z.enum(['run', 'step', 'http', 'llm', 'custom']),
  status: z.enum(['ok', 'error']),
  startTime: timestamp,
  endTime: timestamp,
  durationMs: z.number().nonnegative(),
  attempt: z.int().nonnegative(),
});

type RunTraceScope = NonNullable<Awaited<ReturnType<typeof readRunTraceScope>>>;

export function createRunTraceReader(connection: ClickHouseConnection) {
  const read = createClickHouseReader(connection);

  return async ({ runId, traceId, workspaceId, workflowId }: RunTraceScope) => {
    // The writer can retry an insert before Redis acknowledges it. Return each span ID once.
    const rows = await read(`SELECT
        span_id AS spanId,
        parent_span_id AS parentSpanId,
        nullIf(node_id, '') AS nodeId,
        nullIf(node_type, '') AS nodeType,
        name,
        span_kind AS kind,
        status,
        formatDateTime(start_time, '%Y-%m-%dT%H:%i:%S.%fZ', 'UTC') AS startTime,
        formatDateTime(end_time, '%Y-%m-%dT%H:%i:%S.%fZ', 'UTC') AS endTime,
        duration_ms AS durationMs,
        attempt
      FROM spans
      WHERE workspace_id = {workspace:UUID}
        AND workflow_id = {workflow:UUID}
        AND run_id = {run:UUID}
        AND trace_id = {trace:FixedString(32)}
      ORDER BY start_time, span_id
      LIMIT 1 BY span_id
      FORMAT JSONEachRow`, { workspace: workspaceId, workflow: workflowId, run: runId, trace: traceId });
    return z.array(span).parse(rows);
  };
}

type Options = {
  readScope: typeof readRunTraceScope;
  readTrace: ReturnType<typeof createRunTraceReader>;
  sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) => FastifyReply;
};

const uuid = z.uuid();

export const runTraceRoutes: FastifyPluginAsync<Options> = async (app, options) => {
  app.get<{ Params: { runId: string } }>('/api/v1/runs/:runId/trace', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      await request.jwtVerify();
    } catch {
      return options.sendProblem(reply, 401, 'Unauthorized.', request.url);
    }
    const runId = uuid.safeParse(request.params.runId);
    if (!runId.success) return options.sendProblem(reply, 400, 'Invalid run ID.', request.url);

    const scope = await options.readScope(runId.data, request.user.sub);
    if (!scope) return options.sendProblem(reply, 404, 'Run not found.', request.url);

    try {
      const spans = await options.readTrace(scope);
      return { runId: scope.runId, traceId: scope.traceId, spans };
    } catch {
      request.log.warn('Run trace query failed.');
      return options.sendProblem(reply, 503, 'Run trace is temporarily unavailable.', request.url);
    }
  });
};
