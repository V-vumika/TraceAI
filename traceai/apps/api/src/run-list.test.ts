import fastifyJwt from '@fastify/jwt';
import Fastify, { type FastifyReply } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunCostReader, createRunErrorReader, readWorkspaceRuns, workspaceRunListRoutes } from './run-list';

vi.mock('@traceai/db', () => ({ db: {}, workflows: {}, workflowRuns: {} }));

const workspaceId = '10000000-0000-4000-8000-000000000001';
const otherWorkspace = '10000000-0000-4000-8000-000000000002';
const workflowId = '20000000-0000-4000-8000-000000000001';
const runId = '30000000-0000-4000-8000-000000000001';
const row = {
  id: runId, workflowId, workflowName: 'Summarize', status: 'succeeded',
  createdAt: new Date('2026-12-12T01:00:00Z'), durationMs: 1250,
};
const storedRow = { ...row, cursorCreatedAt: '2026-12-12T01:00:00.000125Z' };
const clickHouse = { endpoint: 'http://127.0.0.1:8123', user: 'fixture', password: 'fixture' };

describe('Workspace runs list', () => {
  let app: ReturnType<typeof Fastify>;
  let authorization: string;
  const readRuns = vi.fn<typeof readWorkspaceRuns>();
  const fetchCosts = vi.fn<typeof fetch>();

  beforeEach(async () => {
    readRuns.mockReset();
    fetchCosts.mockReset();
    vi.stubGlobal('fetch', fetchCosts);
    app = Fastify();
    app.register(fastifyJwt, { secret: 'fixture-workspace-run-list-secret' });
    app.register(workspaceRunListRoutes, {
      requireWorkspaceRole: async (_userId: string, id: string) => id === workspaceId ? { role: 'member' } : null,
      readRuns,
      readCosts: createRunCostReader(clickHouse),
      readErrors: createRunErrorReader(clickHouse),
      sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) =>
        reply.code(status).type('application/problem+json').send({ status, detail, instance }),
    });
    await app.ready();
    authorization = 'Bearer ' + app.jwt.sign({ sub: 'fixture', email: 'fixture@example.com' });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  function request(query: Record<string, string> = {}, workspace = workspaceId, auth = authorization) {
    return app.inject({
      url: `/api/v1/workspaces/${workspace}/runs?${new URLSearchParams(query)}`,
      headers: { authorization: auth },
    });
  }

  it('checks workspace access before reading either database', async () => {
    expect((await request({}, workspaceId, '')).statusCode).toBe(401);
    expect((await request({ q: 'HTTP 503' }, otherWorkspace)).statusCode).toBe(404);
    expect(readRuns).not.toHaveBeenCalled();
    expect(fetchCosts).not.toHaveBeenCalled();
  });

  const invalidFilters: Record<string, string>[] = [
    { minCost: '2', maxCost: '1' },
    { minDurationMs: '2000', maxDurationMs: '1000' },
    { status: 'unknown' },
    { from: '2026-12-12T01:00:00Z', to: '2026-12-11T01:00:00Z' },
    { workflowId: 'invalid' },
    { cursor: 'bad!' },
    { cursor: 'bm90LWpzb24' },
    { cursor: 'a'.repeat(257) },
    { q: '   ' },
    { q: 'a'.repeat(201) },
  ];
  it.each(invalidFilters)('rejects invalid filters %j', async (filters) => {
    expect((await request(filters)).statusCode).toBe(400);
    expect(readRuns).not.toHaveBeenCalled();
    expect(fetchCosts).not.toHaveBeenCalled();
  });

  it('finds matching costs before listing filtered PostgreSQL rows', async () => {
    fetchCosts.mockResolvedValue(new Response(JSON.stringify({ run_id: runId, cost_usd: 0 })));
    readRuns.mockResolvedValue([storedRow]);
    const response = await request({
      workflowId, status: 'succeeded', from: '2026-12-12T06:00:00+05:30',
      to: '2026-12-13T00:00:00Z', minDurationMs: '1000', maxDurationMs: '2000', maxCost: '0',
    });
    expect(response.statusCode).toBe(200);
    expect(fetchCosts).toHaveBeenCalledBefore(readRuns);
    expect(readRuns).toHaveBeenCalledExactlyOnceWith(workspaceId, {
      workflowId, status: 'succeeded', from: new Date('2026-12-12T00:30:00Z'),
      to: new Date('2026-12-13T00:00:00Z'), minDurationMs: 1000, maxDurationMs: 2000, maxCost: 0,
    }, [runId], undefined);
    expect(response.json()).toEqual({
      runs: [{ ...row, createdAt: row.createdAt.toISOString(), costUsd: 0 }],
      hasMore: false,
      nextCursor: null,
      costsAvailable: true,
    });
    const [url, init] = fetchCosts.mock.calls[0]!;
    expect(new URL(String(url)).searchParams.get('param_workspace')).toBe(workspaceId);
    expect(new URL(String(url)).searchParams.get('param_max_cost')).toBe('0');
    expect(init?.body).toContain('GROUP BY run_id, span_id');
    expect(init?.body).toContain('HAVING cost_usd <= {max_cost:Float64}');
  });

  it('resumes after the last visible run at its full timestamp precision', async () => {
    const rows = Array.from({ length: 51 }, (_, index) => ({
      ...storedRow, id: `30000000-0000-4000-8000-${String(51 - index).padStart(12, '0')}`,
    }));
    readRuns.mockResolvedValueOnce(rows).mockResolvedValueOnce([storedRow]);
    fetchCosts.mockResolvedValueOnce(new Response('')).mockResolvedValueOnce(new Response(''));
    const response = await request();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ hasMore: true, costsAvailable: true });
    expect(response.json().runs).toHaveLength(50);
    expect(response.json().runs[0].costUsd).toBeNull();
    const [url] = fetchCosts.mock.calls[0]!;
    expect(new URL(String(url)).searchParams.get('param_run_ids')?.split(',')).toHaveLength(50);
    const nextCursor = response.json().nextCursor as string;
    const next = await request({ cursor: nextCursor });
    expect(next.statusCode).toBe(200);
    expect(next.json()).toMatchObject({
      runs: [{ id: runId }],
      hasMore: false,
      nextCursor: null,
    });
    expect(readRuns).toHaveBeenNthCalledWith(2, workspaceId, {}, undefined, {
      at: storedRow.cursorCreatedAt,
      id: rows[49]?.id,
    });
  });

  it('binds cursors to the applied filters', async () => {
    readRuns.mockResolvedValue(Array.from({ length: 51 }, () => storedRow));
    fetchCosts.mockResolvedValue(new Response(''));
    const first = await request({ status: 'succeeded' });
    const nextCursor = first.json().nextCursor as string;
    expect(nextCursor).toBeTruthy();
    const differentFilters = await request({ status: 'failed', cursor: nextCursor });
    expect(differentFilters.statusCode).toBe(400);
    expect(readRuns).toHaveBeenCalledTimes(1);
    expect(fetchCosts).toHaveBeenCalledTimes(1);
  });

  it('intersects scoped error matches with cost matches before querying PostgreSQL', async () => {
    const secondRun = '30000000-0000-4000-8000-000000000002';
    const unrelatedRun = '30000000-0000-4000-8000-000000000003';
    const q = String.raw`Réponse 50%_\retry`;
    fetchCosts
      .mockResolvedValueOnce(new Response(`{"run_id":"${runId}"}\n{"run_id":"${secondRun}"}`))
      .mockResolvedValueOnce(new Response(`{"run_id":"${runId}","cost_usd":0}\n{"run_id":"${unrelatedRun}","cost_usd":0}`));
    readRuns.mockResolvedValue([storedRow]);
    const response = await request({ workflowId, q: ` ${q} `, status: 'succeeded', minCost: '0' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ runs: [{ id: runId, costUsd: 0 }], nextCursor: null });
    expect(readRuns).toHaveBeenCalledExactlyOnceWith(workspaceId, {
      workflowId, status: 'succeeded', q, minCost: 0,
    }, [runId], undefined);
    const [url, init] = fetchCosts.mock.calls[0]!;
    const parameters = new URL(String(url)).searchParams;
    expect(parameters.get('param_workspace')).toBe(workspaceId);
    expect(parameters.get('param_workflow')).toBe(workflowId);
    expect(parameters.get('param_search_hex')).toBe(Buffer.from(q).toString('hex'));
    expect(init?.body).toContain('SELECT DISTINCT run_id');
    expect(init?.body).toContain("status = 'error'");
    expect(init?.body).toContain('positionCaseInsensitiveUTF8(error_message, unhex({search_hex:String}))');
  });

  it('clears the candidates when no error matches and returns a 503 on search failure', async () => {
    fetchCosts.mockResolvedValueOnce(new Response('')).mockRejectedValueOnce(new Error('fixture unavailable'));
    readRuns.mockResolvedValue([]);
    const response = await request({ q: 'timed out', minCost: '0' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ runs: [], nextCursor: null });
    expect(fetchCosts).toHaveBeenCalledTimes(1);
    expect(readRuns).toHaveBeenCalledExactlyOnceWith(workspaceId, { q: 'timed out', minCost: 0 }, [], undefined);
    readRuns.mockClear();
    const unavailable = await request({ q: 'timed out' });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json().instance).toBe(`/api/v1/workspaces/${workspaceId}/runs`);
    expect(readRuns).not.toHaveBeenCalled();
  });

  it('rejects a cursor from a different error search', async () => {
    fetchCosts.mockResolvedValueOnce(new Response(`{"run_id":"${runId}"}`)).mockResolvedValueOnce(new Response(''));
    readRuns.mockResolvedValue(Array.from({ length: 51 }, () => storedRow));
    const first = await request({ q: 'timeout' });
    const nextCursor = first.json().nextCursor as string;
    expect(nextCursor).toBeTruthy();
    expect((await request({ q: 'connection', cursor: nextCursor })).statusCode).toBe(400);
    expect(readRuns).toHaveBeenCalledTimes(1);
    expect(fetchCosts).toHaveBeenCalledTimes(2);
  });
  it('keeps unfiltered runs available when ClickHouse fails', async () => {
    fetchCosts.mockRejectedValue(new Error('fixture unavailable'));
    readRuns.mockResolvedValue([storedRow]);
    const response = await request();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ runs: [{ id: runId, costUsd: null }], costsAvailable: false });
    readRuns.mockClear();
    expect((await request({ minCost: '0' })).statusCode).toBe(503);
    expect(readRuns).not.toHaveBeenCalled();
  });
});
