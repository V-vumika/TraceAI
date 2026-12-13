import fastifyJwt from '@fastify/jwt';
import Fastify, { type FastifyReply } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunTraceReader, runTraceRoutes } from './run-trace';

const scope = {
  runId: '10000000-0000-4000-8000-000000000001',
  traceId: '10000000000040008000000000000001',
  workspaceId: '20000000-0000-4000-8000-000000000001',
  workflowId: '30000000-0000-4000-8000-000000000001',
};
const userId = '40000000-0000-4000-8000-000000000001';
const root = {
  spanId: '0123456789abcdef',
  parentSpanId: null,
  name: 'workflow.run',
  kind: 'run',
  status: 'error',
  startTime: '2026-12-12T10:00:00.000123Z',
  endTime: '2026-12-12T10:00:00.001678Z',
  durationMs: 1.555,
  attempt: 0,
  nodeId: null,
  nodeType: null,
};
const child = {
  ...root,
  spanId: 'fedcba9876543210',
  parentSpanId: root.spanId,
  name: 'workflow.step',
  kind: 'step',
  startTime: '2026-12-12T10:00:00.000125Z',
  durationMs: 1.553,
  attempt: 1,
  nodeId: 'fetch-weather',
  nodeType: 'http-request',
};

describe('Run trace API', () => {
  let app: ReturnType<typeof Fastify>;
  let authorization: string;
  const readScope = vi.fn(async (_runId: string, _userId: string): Promise<typeof scope | undefined> => scope);
  const fetchTrace = vi.fn<typeof fetch>();

  beforeEach(async () => {
    readScope.mockClear();
    fetchTrace.mockReset();
    vi.stubGlobal('fetch', fetchTrace);
    app = Fastify();
    app.register(fastifyJwt, { secret: 'run-trace-test-access-secret' });
    app.register(runTraceRoutes, {
      readScope,
      readTrace: createRunTraceReader({
        endpoint: 'http://127.0.0.1:8123',
        user: 'reader',
        password: 'fixture',
      }),
      sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) =>
        reply.code(status).type('application/problem+json').send({ status, detail, instance }),
    });
    await app.ready();
    authorization = 'Bearer ' + app.jwt.sign({ sub: userId, email: 'member@example.com' });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  function request(id = scope.runId, auth = authorization) {
    return app.inject({ url: `/api/v1/runs/${id}/trace`, headers: { authorization: auth } });
  }

  it('requires a valid user token and validates the run ID before lookup', async () => {
    expect((await request(scope.runId, '')).statusCode).toBe(401);
    expect((await request(scope.runId, 'Bearer not-a-jwt')).statusCode).toBe(401);
    expect((await request('invalid')).statusCode).toBe(400);
    expect(readScope).not.toHaveBeenCalled();
    expect(fetchTrace).not.toHaveBeenCalled();
  });

  it('hides unavailable runs and skips ClickHouse', async () => {
    readScope.mockResolvedValueOnce(undefined);
    const response = await request();
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ detail: 'Run not found.' });
    expect(readScope).toHaveBeenCalledExactlyOnceWith(scope.runId, userId);
    expect(fetchTrace).not.toHaveBeenCalled();
  });

  it('returns scoped span summaries, preserving parent relationships and timestamp precision', async () => {
    const internal = { ...root, input: 'private input', payload_ref: 'internal key' };
    fetchTrace.mockResolvedValueOnce(new Response([internal, child].map((row) => JSON.stringify(row)).join('\n')));
    const response = await request();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ runId: scope.runId, traceId: scope.traceId, spans: [root, child] });
    const [url, requestInit] = fetchTrace.mock.calls[0]!;
    const params = new URL(String(url)).searchParams;
    expect(params.get('param_workspace')).toBe(scope.workspaceId);
    expect(params.get('param_workflow')).toBe(scope.workflowId);
    expect(params.get('param_run')).toBe(scope.runId);
    expect(params.get('param_trace')).toBe(scope.traceId);
    expect(requestInit?.body).toContain('ORDER BY start_time, span_id');
    expect(requestInit?.body).toContain('LIMIT 1 BY span_id');
  });

  it('returns an empty span list if the accessible run has no stored spans', async () => {
    fetchTrace.mockResolvedValueOnce(new Response(''));
    const response = await request();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ runId: scope.runId, traceId: scope.traceId, spans: [] });
  });

  it.each([
    { status: 500, body: 'internal database error' },
    { status: 200, body: '{"spanId":"invalid"}' },
  ])('returns a retryable 503 when ClickHouse cannot supply a valid trace ($status)', async ({ status, body }) => {
    fetchTrace.mockResolvedValueOnce(new Response(body, { status }));
    const response = await request();
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ detail: 'Run trace is temporarily unavailable.' });
    expect(response.body).not.toContain(body);
  });
});
