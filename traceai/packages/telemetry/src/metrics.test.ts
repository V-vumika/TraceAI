import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createSchedulerMetrics, createWorkerMetrics, startMetricsServer } from './metrics';

it('serves scrapeable Prometheus text and refreshes queue depth at scrape time', async () => {
  const readQueue = vi.fn().mockResolvedValueOnce({ wait: 4, active: 2 })
    .mockRejectedValueOnce(new Error('Redis unavailable'));
  const metrics = createSchedulerMetrics(readQueue);
  metrics.repairs.inc({ kind: 'timed_out' });
  const server = startMetricsServer(metrics, 0);
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP listener.');
    const origin = `http://127.0.0.1:${address.port}`;
    const response = await fetch(origin + '/metrics');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    const text = await response.text();
    expect(text).toContain('queue_waiting_jobs 4');
    expect(text).toContain('queue_active_jobs 2');
    expect(text).toContain('reconciler_repairs_total{kind="timed_out"} 1');
    expect(await (await fetch(origin + '/metrics')).text()).toContain('queue_waiting_jobs Nan');
    expect((await fetch(origin + '/')).status).toBe(404);
    expect((await fetch(origin + '/metrics', { method: 'POST' })).status).toBe(405);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it('keeps worker registries isolated and exposes histogram counts and seconds', async () => {
  const worker = createWorkerMetrics();
  const other = createWorkerMetrics();
  const labels = { status: 'success', node_type: 'javascript' };
  worker.steps.inc(labels);
  worker.duration.observe(labels, 0.2);
  worker.stalled.inc();
  const text = await worker.registry.metrics();
  expect(text).toContain('engine_steps_total{status="success",node_type="javascript"} 1');
  expect(text).toContain('engine_step_duration_seconds_sum{status="success",node_type="javascript"} 0.2');
  expect(text).toContain('queue_stalled_total 1');
  expect(await other.registry.metrics()).toContain('queue_stalled_total 0');
});
