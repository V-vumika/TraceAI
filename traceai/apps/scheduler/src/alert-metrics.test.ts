import { afterEach, expect, it, vi } from 'vitest';
import { createAlertMetricReader } from './alert-metrics';

const connection = { endpoint: 'http://127.0.0.1:8123', user: 'reader', password: 'fixture' };
const windowEnd = new Date('2026-12-17T12:30:00Z');
const workspaceId = '10000000-0000-4000-8000-000000000001';
const workflowId = '20000000-0000-4000-8000-000000000001';

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  ['error_rate', 'run_metrics_1m', 'sum(errors) / nullIf(sum(runs), 0)', 0.25, 0.25],
  ['p95_latency_ms', 'run_metrics_1m', 'quantilesTDigestMerge(0.5, 0.95, 0.99)(duration_quantiles)[2]', 450, 450],
  ['failed_runs', 'run_metrics_1m', 'sum(errors)', '7', 7],
  ['cost_usd', 'step_metrics_1m', 'sum(priced_calls) = 0, NULL, sum(cost_usd)', null, null],
] as const)('reads %s from scoped minute rollups', async (metric, table, expression, result, expected) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ value: result })));
  vi.stubGlobal('fetch', fetch);
  const leadership = new AbortController();
  const read = createAlertMetricReader(connection);
  await expect(read({ workspaceId, workflowId, windowMinutes: 15, metric }, windowEnd, leadership.signal))
    .resolves.toBe(expected);
  const [url, request] = fetch.mock.calls[0]!;
  const query = new URL(String(url)).searchParams;
  expect(query.get('param_workspace')).toBe(workspaceId);
  expect(query.get('param_workflow')).toBe(workflowId);
  expect(query.get('param_from')).toBe(String(Date.parse('2026-12-17T12:15:00Z')));
  expect(query.get('param_to')).toBe(String(windowEnd.getTime()));
  expect(request?.body).toContain(`FROM ${table}`);
  expect(request?.body).toContain(expression);
  expect(request?.body).toContain("mode = 'production'");
  expect(request?.body).toContain('workflow_id = {workflow:UUID}');
  if (metric === 'cost_usd') expect(request?.body).toContain("span_kind = 'llm'");
  leadership.abort();
  expect(request?.signal?.aborted).toBe(true);
});

it('reads workspace-wide metrics and rejects an invalid aggregate response', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{"value":"invalid"}'));
  vi.stubGlobal('fetch', fetch);
  const read = createAlertMetricReader(connection);
  await expect(read(
    { workspaceId, workflowId: null, windowMinutes: 1, metric: 'failed_runs' },
    windowEnd,
    new AbortController().signal,
  )).rejects.toThrow('invalid alert metric');
  const [url, request] = fetch.mock.calls[0]!;
  expect(new URL(String(url)).searchParams.has('param_workflow')).toBe(false);
  expect(request?.body).not.toContain('workflow_id =');
});
