import fastifyJwt from '@fastify/jwt';
import Fastify, { type FastifyReply } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunSpanReader, createRunTraceReader, createSpanContentReader, runTraceRoutes } from './run-trace';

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
const llmDetail = {
  ...child,
  name: 'gen_ai.chat',
  kind: 'llm',
  provider: 'mock',
  model: 'mock-1',
  inputTokens: '9007199254740993',
  outputTokens: '0',
  costUsd: 0,
  errorType: 'provider-error',
  errorMessage: 'The model provider request failed.',
  input: 'Redacted prompt [REDACTED]',
  output: null,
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
    const clickHouse = { endpoint: 'http://127.0.0.1:8123', user: 'reader', password: 'fixture' };
    app.register(runTraceRoutes, {
      readScope,
      readTrace: createRunTraceReader(clickHouse),
      readSpan: createRunSpanReader(clickHouse, createSpanContentReader('http://127.0.0.1:4318', 'test-internal')),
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

  function requestSpan(id = child.spanId, auth = authorization) {
    return app.inject({ url: `/api/v1/runs/${scope.runId}/trace/spans/${id}`, headers: { authorization: auth } });
  }

  it('checks authorization and span ID before looking up span content', async () => {
    expect((await requestSpan(child.spanId, '')).statusCode).toBe(401);
    expect((await requestSpan('invalid')).statusCode).toBe(400);
    expect(readScope).not.toHaveBeenCalled();
    readScope.mockResolvedValueOnce(undefined);
    expect((await requestSpan()).statusCode).toBe(404);
    expect(fetchTrace).not.toHaveBeenCalled();
  });

  it('returns the selected inline span with precise token counts, zero cost, and stored error', async () => {
    fetchTrace.mockResolvedValueOnce(new Response(JSON.stringify({ ...llmDetail, payloadBucket: '', payloadRef: '' })));
    const res = await requestSpan();
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({ span: { ...llmDetail, contentUnavailable: false } });
    const [url, init] = fetchTrace.mock.calls[0]!;
    const params = new URL(String(url)).searchParams;
    expect(params.get('param_workspace')).toBe(scope.workspaceId);
    expect(params.get('param_run')).toBe(scope.runId);
    expect(params.get('param_trace')).toBe(scope.traceId);
    expect(params.get('param_span')).toBe(child.spanId);
    expect(init?.body).toContain('AND span_id = {span:FixedString(16)}');
    expect(fetchTrace).toHaveBeenCalledTimes(1);
  });

  it('returns 404 for a span outside the scoped trace', async () => {
    fetchTrace.mockResolvedValueOnce(new Response(''));
    expect((await requestSpan()).statusCode).toBe(404);
    expect(fetchTrace).toHaveBeenCalledTimes(1);
  });

  it('loads offloaded content by scoped reference without returning the storage location', async () => {
    const payloadRef = `trace-batches/${'a'.repeat(64)}.json`;
    fetchTrace
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...llmDetail, input: null, payloadBucket: 'test', payloadRef })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ input: 'Stored prompt', output: 'Stored response' })));
    const res = await requestSpan();
    expect(res.statusCode).toBe(200);
    expect(res.json().span).toMatchObject({ input: 'Stored prompt', output: 'Stored response', contentUnavailable: false });
    expect(res.json().span).not.toHaveProperty('payloadRef');
    expect(res.json().span).not.toHaveProperty('payloadBucket');
    const [url, init] = fetchTrace.mock.calls[1]!;
    expect(String(url)).toBe('http://127.0.0.1:4318/internal/trace-span-content');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer test-internal' });
    expect(JSON.parse(String(init?.body))).toEqual({
      bucket: 'test', key: payloadRef, traceId: scope.traceId, spanId: child.spanId,
    });
  });

  it('preserves metadata when offloaded content is unavailable', async () => {
    fetchTrace
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...llmDetail, input: null, payloadBucket: 'test', payloadRef: 'missing' })))
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    const res = await requestSpan();
    expect(res.statusCode).toBe(200);
    expect(res.json().span).toMatchObject({ provider: 'mock', input: null, costUsd: 0, contentUnavailable: true });
  });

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
