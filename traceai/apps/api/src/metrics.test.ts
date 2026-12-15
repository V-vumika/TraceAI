import fastifyJwt from '@fastify/jwt';
import Fastify, { type FastifyReply } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClickHouseMetricsReader, workspaceMetricsRoutes } from './metrics';

const workspaceId = '10000000-0000-4000-8000-000000000001';
const otherWorkspaceId = '10000000-0000-4000-8000-000000000002';
const workflowId = '20000000-0000-4000-8000-000000000001';
const userId = '30000000-0000-4000-8000-000000000001';
const from = '2026-12-11T01:00:00Z';
const to = '2026-12-12T01:00:00Z';
const range = { from, to };
const endpoint = 'http://127.0.0.1:8123';

describe('Workspace metrics', () => {
  let app: ReturnType<typeof Fastify>;
  let authorization: string;
  const fetchMetrics = vi.fn<typeof fetch>();
  const requireWorkspaceRole = vi.fn(
    async (_userId: string, workspace: string, _roles: string[]): Promise<{ role: string } | null> =>
      workspace === workspaceId ? { role: 'member' } : null,
  );

  beforeEach(async () => {
    fetchMetrics.mockReset();
    requireWorkspaceRole.mockClear();
    vi.stubGlobal('fetch', fetchMetrics);
    app = Fastify();
    app.register(fastifyJwt, { secret: 'workspace-metrics-test-access-secret' });
    app.register(workspaceMetricsRoutes, {
      requireWorkspaceRole,
      readMetrics: createClickHouseMetricsReader({ endpoint, user: 'reader', password: 'fixture' }),
      sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) =>
        reply.code(status).type('application/problem+json').send({ status, detail, instance }),
    });
    await app.ready();
    authorization = 'Bearer ' + app.jwt.sign({ sub: userId, email: 'metrics@example.com' });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  function request(query: Record<string, string>, workspace = workspaceId, auth = authorization) {
    return app.inject({
      url: `/api/v1/workspaces/${workspace}/metrics?${new URLSearchParams(query)}`,
      headers: { authorization: auth },
    });
  }

  it('requires a valid user token and hides other workspaces', async () => {
    expect((await request(range, workspaceId, '')).statusCode).toBe(401);
    expect((await request(range, workspaceId, 'Bearer invalid')).statusCode).toBe(401);
    expect((await request(range, otherWorkspaceId)).statusCode).toBe(404);
    expect(requireWorkspaceRole).toHaveBeenCalledExactlyOnceWith(userId, otherWorkspaceId, ['owner', 'member']);
    expect(fetchMetrics).not.toHaveBeenCalled();
  });

  it('rejects an invalid workspace ID before checking membership', async () => {
    expect((await request(range, 'invalid')).statusCode).toBe(400);
    expect(requireWorkspaceRole).not.toHaveBeenCalled();
    expect(fetchMetrics).not.toHaveBeenCalled();
  });

  it('uses the authorized workspace and binds the time and workflow filters', async () => {
    fetchMetrics.mockResolvedValue(new Response('{"group_key":"2026-12-11T00:00:00Z","value":"4"}\n'));
    const response = await request({ ...range, from: '2026-12-11T06:30:00+05:30', workflowId });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      metric: 'runs',
      groupBy: 'day',
      mode: 'production',
      workflowId,
      from: '2026-12-11T01:00:00.000Z',
      to: '2026-12-12T01:00:00.000Z',
      points: [{ key: '2026-12-11T00:00:00Z', value: 4 }],
    });
    const [url, init] = fetchMetrics.mock.calls[0]!;
    const query = new URL(String(url)).searchParams;
    expect(query.get('param_workspace')).toBe(workspaceId);
    expect(query.get('param_workflow')).toBe(workflowId);
    expect(query.get('param_mode')).toBe('production');
    expect(query.get('param_from')).toBe(String(Date.parse(from)));
    expect(query.get('param_to')).toBe(String(Date.parse(to)));
    expect(init?.body).toContain('FROM run_metrics_1m');
    expect(init?.body).toContain('GROUP BY toStartOfDay(minute)');
    expect(init?.body).toContain("formatDateTime(toStartOfDay(minute), '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS group_key");
    expect(init?.body).toContain('workspace_id = {workspace:UUID}');
    expect(init?.body).toContain('workflow_id = {workflow:UUID}');
    expect(init?.body).not.toContain(workspaceId);
  });

  it.each([
    [{}, 'missing range'],
    [{ ...range, from: '2026-12-11T01:00:00' }, 'time without offset'],
    [{ from: to, to: from }, 'reversed range'],
    [{ from, to: '2027-01-12T01:00:00Z' }, 'range beyond retention'],
    [{ ...range, workflowId: 'invalid' }, 'invalid workflow'],
    [{ ...range, metric: 'p90' }, 'unsupported metric'],
    [{ ...range, groupBy: 'unknown' }, 'unsupported grouping'],
    [{ ...range, metric: 'runs', groupBy: 'node' }, 'grouping incompatible with run metric'],
    [{ ...range, metric: 'runs', groupBy: 'workflow_node' }, 'ranking incompatible with run metric'],
    [{ ...range, mode: 'other' }, 'unsupported mode'],
  ] satisfies [Record<string, string>, string][])('returns a problem for %j (%s)', async (query, _reason) => {
    const response = await request(query);
    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(fetchMetrics).not.toHaveBeenCalled();
  });

  it('groups LLM costs by model and provider and preserves missing and zero costs', async () => {
    fetchMetrics.mockResolvedValue(new Response(
      '{"group_key":"same-model","provider":"provider-a","value":0}\n' +
      '{"group_key":"same-model","provider":"provider-b","value":null}\n',
    ));
    const response = await request({ ...range, metric: 'cost_usd', groupBy: 'model', mode: 'external' });
    expect(response.statusCode).toBe(200);
    expect(response.json().points).toEqual([
      { key: 'same-model', provider: 'provider-a', value: 0 },
      { key: 'same-model', provider: 'provider-b', value: null },
    ]);
    const [url, init] = fetchMetrics.mock.calls[0]!;
    expect(new URL(String(url)).searchParams.get('param_mode')).toBe('');
    expect(init?.body).toContain("span_kind = 'llm'");
    expect(init?.body).toContain('GROUP BY group_key, provider');
  });

  it.each([
    ['p50', 'hour', 'run', 1],
    ['p95', 'hour', 'run', 2],
    ['p99', 'hour', 'run', 3],
    ['step_p50', 'node', 'step', 1],
    ['step_p95', 'node', 'step', 2],
    ['step_p99', 'node', 'step', 3],
    ['llm_p50', 'model', 'llm', 1],
    ['llm_p95', 'model', 'llm', 2],
    ['llm_p99', 'model', 'llm', 3],
  ] as const)('merges stored duration states for %s', async (metric, groupBy, source, index) => {
    const point = groupBy === 'model'
      ? { key: 'mock-1', provider: 'mock', value: 123.45 }
      : { key: groupBy === 'node' ? 'summarize' : from, value: 123.45 };
    const { key, ...row } = point;
    fetchMetrics.mockResolvedValue(new Response(JSON.stringify({ group_key: key, ...row })));

    const response = await request({ ...range, metric, groupBy, workflowId });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ metric, groupBy, points: [point] });
    const [url, init] = fetchMetrics.mock.calls[0]!;
    expect(new URL(String(url)).searchParams.get('param_workflow')).toBe(workflowId);
    expect(init?.body).toContain(`quantilesTDigestMerge(0.5, 0.95, 0.99)(duration_quantiles)[${index}] AS value`);
    expect(init?.body).toContain(source === 'run' ? 'FROM run_metrics_1m' : 'FROM step_metrics_1m');
    if (source !== 'run') expect(init?.body).toContain(`AND span_kind = '${source}'`);
  });

  it('preserves large integers and returns an empty list when no rows match', async () => {
    fetchMetrics.mockResolvedValueOnce(new Response('{"group_key":null,"value":"9223372036854775807"}\n'));
    const query = { ...range, metric: 'input_tokens', groupBy: 'workflow' };
    const large = await request(query);
    expect(large.json().points).toEqual([{ key: null, value: '9223372036854775807' }]);

    fetchMetrics.mockResolvedValueOnce(new Response(''));
    const empty = await request(query);
    expect(empty.statusCode).toBe(200);
    expect(empty.json().points).toEqual([]);
  });

  it.each([
    ['step_errors', 'sum(errors)', '9223372036854775807'],
    ['step_p95', 'quantilesTDigestMerge(0.5, 0.95, 0.99)(duration_quantiles)[2]', 1300],
  ] as const)('ranks nodes by %s separately for each workflow', async (metric, expression, value) => {
    const otherWorkflow = '20000000-0000-4000-8000-000000000002';
    const rows = [workflowId, otherWorkflow].map((id) => ({ group_key: 'classify', workflow_id: id, value }));
    fetchMetrics.mockResolvedValue(new Response(rows.map((row) => JSON.stringify(row)).join('\n')));

    const response = await request({ ...range, metric, groupBy: 'workflow_node' });
    expect(response.statusCode).toBe(200);
    expect(response.json().points).toEqual([workflowId, otherWorkflow].map((id) => ({ key: 'classify', workflowId: id, value })));
    const sql = fetchMetrics.mock.calls[0]![1]?.body;
    expect(sql).toContain(`${expression} AS value`);
    expect(sql).toContain('GROUP BY workflow_id, group_key');
    expect(sql).toContain('ORDER BY value DESC, group_key ASC, workflow_id ASC LIMIT 10');
  });

  it('scopes both sides of node cost attribution and preserves a recorded zero', async () => {
    fetchMetrics.mockResolvedValue(new Response('{"group_key":"classify","workflow_id":null,"value":0}\n'));
    const response = await request({ ...range, metric: 'cost_usd', groupBy: 'workflow_node', mode: 'external' });
    expect(response.statusCode).toBe(200);
    expect(response.json().points).toEqual([{ key: 'classify', workflowId: null, value: 0 }]);
    const [url, init] = fetchMetrics.mock.calls[0]!;
    expect(new URL(String(url)).searchParams.get('param_mode')).toBe('');
    const sql = String(init?.body);
    expect(sql.match(/workspace_id = \{workspace:UUID\} AND mode = \{mode:String\}/g)).toHaveLength(2);
    expect(sql).toContain('LEFT ANY JOIN parent_steps');
    expect(sql).toContain('isNotNull(cost_usd)');
  });

  it('returns a generic service problem if ClickHouse fails', async () => {
    fetchMetrics.mockResolvedValue(new Response('database diagnostic', { status: 500 }));
    const response = await request(range);
    expect(response.statusCode).toBe(503);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json().detail).toBe('Workspace metrics are temporarily unavailable.');
  });
});
