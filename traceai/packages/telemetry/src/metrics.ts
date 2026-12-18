import { createServer } from 'node:http';
import { Counter, Gauge, Histogram, Registry } from 'prom-client';

type Metrics = { registry: Registry; collect?: () => Promise<void> };
const latencyBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

export function startMetricsServer(
  { registry, collect }: Metrics, port: number, host = '127.0.0.1',
) {
  let pending: Promise<string> | undefined;
  const server = createServer(async (request, response) => {
    if (request.url !== '/metrics') {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' }).end();
      return;
    }
    try {
      // Concurrent scrapes share one sample of the external dependencies.
      pending ??= Promise.resolve().then(collect).then(() => registry.metrics()).finally(() => {
        pending = undefined;
      });
      const body = await pending;
      response.writeHead(200, { 'Content-Type': registry.contentType, 'Cache-Control': 'no-store' }).end(body);
    } catch {
      response.writeHead(503, { 'Cache-Control': 'no-store' }).end('Metrics unavailable\n');
    }
  });
  server.on('error', (error) => console.warn('Metrics listener failed', error.message));
  server.listen(port, host);
  return server;
}

export function createWorkerMetrics() {
  const registry = new Registry();
  const registers = [registry];
  const labels = ['status', 'node_type'] as const;
  const steps = new Counter({
    name: 'engine_steps_total', help: 'Observed step execution outcomes, including retry attempts.',
    labelNames: labels, registers,
  });
  const duration = new Histogram({
    name: 'engine_step_duration_seconds', help: 'Executor duration in seconds.',
    labelNames: labels, buckets: latencyBuckets, registers,
  });
  const scheduling = new Histogram({
    name: 'engine_scheduling_latency_seconds', help: 'Time from step completion to successful enqueue of follow-up jobs.',
    buckets: latencyBuckets, registers,
  });
  const stalled = new Counter({
    name: 'queue_stalled_total', help: 'BullMQ stalled step jobs detected by this worker.', registers,
  });
  return { registry, steps, duration, scheduling, stalled };
}

export function createSchedulerMetrics(readQueue: () => Promise<{ wait: number; active: number }>) {
  const registry = new Registry();
  const registers = [registry];
  const waiting = new Gauge({ name: 'queue_waiting_jobs', help: 'BullMQ jobs waiting for a step worker.', registers });
  const active = new Gauge({ name: 'queue_active_jobs', help: 'BullMQ jobs currently active in the step queue.', registers });
  const repairs = new Counter({
    name: 'reconciler_repairs_total', help: 'Successful reconciler repairs by kind.',
    labelNames: ['kind'] as const, registers,
  });
  async function collect() {
    try {
      const counts = await readQueue();
      waiting.set(counts.wait);
      active.set(counts.active);
    } catch {
      waiting.set(NaN);
      active.set(NaN);
    }
  }
  return { registry, collect, repairs };
}

export function createIngestMetrics(readLag: () => Promise<number>) {
  const registry = new Registry();
  const registers = [registry];
  const received = new Counter({
    name: 'ingest_spans_received_total', help: 'Spans decoded from authenticated OTLP requests, including retries.', registers,
  });
  const dropped = new Counter({
    name: 'ingest_spans_dropped_total', help: 'Decoded spans rejected before acceptance into the trace buffer.',
    labelNames: ['reason'] as const, registers,
  });
  const lag = new Gauge({
    name: 'stream_lag', help: 'Age in seconds of the oldest unsettled trace batch in Redis.', registers,
  });
  async function collect() {
    try {
      lag.set(await readLag());
    } catch {
      lag.set(NaN);
    }
  }
  return { registry, collect, received, dropped };
}

export function createTraceWriterMetrics() {
  const registry = new Registry();
  const registers = [registry];
  const insertDuration = new Histogram({
    name: 'clickhouse_insert_duration_seconds', help: 'ClickHouse span batch insert duration in seconds.',
    labelNames: ['status'] as const, buckets: latencyBuckets, registers,
  });
  const deadLetters = new Counter({
    name: 'ingest_trace_batches_dead_lettered_total', help: 'Trace batches moved to the dead-letter stream.',
    labelNames: ['stage'] as const, registers,
  });
  return { registry, insertDuration, deadLetters };
}
