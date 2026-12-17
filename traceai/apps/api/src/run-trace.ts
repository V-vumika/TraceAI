import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createClickHouseReader, type ClickHouseConnection } from '@traceai/clickhouse';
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

const spanColumns = `span_id AS spanId,
  parent_span_id AS parentSpanId,
  nullIf(node_id, '') AS nodeId,
  nullIf(node_type, '') AS nodeType,
  name,
  span_kind AS kind,
  status,
  formatDateTime(start_time, '%Y-%m-%dT%H:%i:%S.%fZ', 'UTC') AS startTime,
  formatDateTime(end_time, '%Y-%m-%dT%H:%i:%S.%fZ', 'UTC') AS endTime,
  duration_ms AS durationMs,
  attempt`;

const spanScope = `workspace_id = {workspace:UUID}
  AND workflow_id = {workflow:UUID}
  AND run_id = {run:UUID}
  AND trace_id = {trace:FixedString(32)}`;

function scopeParameters({ runId, traceId, workspaceId, workflowId }: RunTraceScope) {
  return { workspace: workspaceId, workflow: workflowId, run: runId, trace: traceId };
}

export function createRunTraceReader(connection: ClickHouseConnection) {
  const read = createClickHouseReader(connection);

  return async (scope: RunTraceScope) => {
    // The writer can retry an insert before Redis acknowledges it. Return each span ID once.
    const rows = await read(`SELECT ${spanColumns}
      FROM spans
      WHERE ${spanScope}
      ORDER BY start_time, span_id
      LIMIT 1 BY span_id
      FORMAT JSONEachRow`, scopeParameters(scope));
    return z.array(span).parse(rows);
  };
}

const content = z.object({ input: z.string().nullable(), output: z.string().nullable() });
const tokenCount = z.string().regex(/^\d+$/).nullable();
const spanDetail = span.extend({
  ...content.shape,
  provider: z.string().nullable(),
  model: z.string().nullable(),
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  costUsd: z.number().nonnegative().nullable(),
  errorType: z.string().nullable(),
  errorMessage: z.string().nullable(),
  payloadBucket: z.string(),
  payloadRef: z.string(),
});

type PayloadLocation = { bucket: string; key: string; traceId: string; spanId: string };

export function createSpanContentReader(origin: string, internalToken: string | undefined) {
  const url = new URL('/internal/trace-span-content', origin);
  const token = internalToken?.trim();
  return async (location: PayloadLocation) => {
    if (!token) throw new Error('Trace payload access is unavailable.');
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(location),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Trace payload could not be read.');
    }
    return content.parse(await response.json());
  };
}

export function createRunSpanReader(
  connection: ClickHouseConnection,
  readContent: ReturnType<typeof createSpanContentReader>,
) {
  const read = createClickHouseReader(connection);

  return async (scope: RunTraceScope, id: string) => {
    const [row] = await read(`SELECT ${spanColumns},
        nullIf(gen_ai_system, '') AS provider,
        nullIf(gen_ai_model, '') AS model,
        input_tokens AS inputTokens,
        output_tokens AS outputTokens,
        cost_usd AS costUsd,
        nullIf(error_type, '') AS errorType,
        nullIf(error_message, '') AS errorMessage,
        nullIf(input, '') AS input,
        nullIf(output, '') AS output,
        payload_bucket AS payloadBucket,
        payload_ref AS payloadRef
      FROM spans
      WHERE ${spanScope} AND span_id = {span:FixedString(16)}
      ORDER BY start_time
      LIMIT 1
      FORMAT JSONEachRow`, { ...scopeParameters(scope), span: id });
    if (row === undefined) return;
    const { payloadBucket, payloadRef, ...detail } = spanDetail.parse(row);
    if (!payloadRef) return { ...detail, contentUnavailable: false };
    try {
      const loaded = await readContent({
        bucket: payloadBucket, key: payloadRef, traceId: scope.traceId, spanId: id,
      });
      return { ...detail, ...loaded, contentUnavailable: false };
    } catch {
      return { ...detail, contentUnavailable: true };
    }
  };
}

type Options = {
  readScope: typeof readRunTraceScope;
  readTrace: ReturnType<typeof createRunTraceReader>;
  readSpan: ReturnType<typeof createRunSpanReader>;
  sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) => FastifyReply;
};

const uuid = z.uuid();
type Params = { runId: string; spanId?: string };

export const runTraceRoutes: FastifyPluginAsync<Options> = async (app, options) => {
  async function handler(request: FastifyRequest<{ Params: Params }>, reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    try {
      await request.jwtVerify();
    } catch {
      return options.sendProblem(reply, 401, 'Unauthorized.', request.url);
    }
    const runId = uuid.safeParse(request.params.runId);
    if (!runId.success) return options.sendProblem(reply, 400, 'Invalid run ID.', request.url);
    const id = request.params.spanId;
    if (id !== undefined && !spanId.safeParse(id).success) {
      return options.sendProblem(reply, 400, 'Invalid span ID.', request.url);
    }

    const scope = await options.readScope(runId.data, request.user.sub);
    if (!scope) return options.sendProblem(reply, 404, 'Run not found.', request.url);

    try {
      if (id !== undefined) {
        const detail = await options.readSpan(scope, id);
        if (!detail) return options.sendProblem(reply, 404, 'Span not found.', request.url);
        return { span: detail };
      }
      const spans = await options.readTrace(scope);
      return { runId: scope.runId, traceId: scope.traceId, spans };
    } catch {
      request.log.warn('Run trace query failed.');
      return options.sendProblem(reply, 503, 'Run trace is temporarily unavailable.', request.url);
    }
  }

  app.get<{ Params: Params }>('/api/v1/runs/:runId/trace', handler);
  app.get<{ Params: Params }>('/api/v1/runs/:runId/trace/spans/:spanId', handler);
};
