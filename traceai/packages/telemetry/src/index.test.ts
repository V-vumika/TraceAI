import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { context, propagation, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTelemetry } from './index';

type Export = { path: string | undefined; headers: IncomingHttpHeaders; body: Buffer };
let receiver: Server | undefined;
let stop: ReturnType<typeof startTelemetry>;

async function listen(status = 200) {
  const exports: Export[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      exports.push({ path: request.url, headers: request.headers, body: Buffer.concat(chunks) });
      response.writeHead(status).end();
    });
  });
  receiver = server;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test receiver has no TCP address.');
  return { exports, endpoint: `http://127.0.0.1:${address.port}` };
}

describe('worker telemetry', () => {
  beforeEach(() => {
    for (const name of [
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      'OTEL_EXPORTER_OTLP_HEADERS',
      'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
      'OTEL_EXPORTER_OTLP_COMPRESSION',
      'OTEL_EXPORTER_OTLP_TRACES_COMPRESSION',
      'OTEL_SERVICE_NAME',
      'OTEL_SDK_DISABLED',
      'INGEST_INTERNAL_TOKEN',
    ]) vi.stubEnv(name, undefined);
    vi.stubEnv('OTEL_TRACES_SAMPLER', 'always_on');
    vi.stubEnv('OTEL_BSP_MAX_EXPORT_BATCH_SIZE', '512');
    vi.stubEnv('OTEL_BSP_MAX_QUEUE_SIZE', '2048');
  });

  afterEach(async () => {
    await stop?.();
    stop = undefined;
    if (receiver?.listening) {
      const server = receiver;
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    }
    receiver = undefined;
    trace.disable();
    context.disable();
    propagation.disable();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('leaves tracing disabled without an endpoint or with the SDK disabled', () => {
    expect(startTelemetry('traceai-worker')).toBeUndefined();
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://127.0.0.1:4318');
    vi.stubEnv('OTEL_SDK_DISABLED', 'true');
    expect(startTelemetry('traceai-worker')).toBeUndefined();
  });

  it('handles invalid settings without logging credentials from the endpoint', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'https://fake-user:fixture-secret@collector.example');
    expect(startTelemetry('traceai-worker')).toBeUndefined();
    expect(warning).toHaveBeenCalledExactlyOnceWith('Trace export could not start. Check the OpenTelemetry configuration.');
  });

  it('sends finished spans together in a background OTLP batch and flushes on shutdown', async () => {
    const { exports, endpoint } = await listen();
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', `${endpoint}/telemetry/`);
    vi.stubEnv('INGEST_INTERNAL_TOKEN', 'fixture-ingest-token');
    vi.stubEnv('OTEL_BSP_SCHEDULE_DELAY', '50');
    stop = startTelemetry('traceai-worker');
    expect(stop).toBeTypeOf('function');

    const tracer = trace.getTracer('traceai-test');
    tracer.startSpan('batch-probe-one').end();
    tracer.startSpan('batch-probe-two').end();
    expect(exports).toHaveLength(0);
    await vi.waitFor(() => expect(exports).toHaveLength(1), { timeout: 3000 });
    const batch = exports[0]!;
    expect(batch.path).toBe('/telemetry/v1/traces');
    expect(batch.headers).toMatchObject({
      'content-type': 'application/x-protobuf',
      authorization: 'Bearer fixture-ingest-token',
    });
    expect(batch.body.includes('traceai-worker')).toBe(true);
    expect(batch.body.includes('batch-probe-one')).toBe(true);
    expect(batch.body.includes('batch-probe-two')).toBe(true);

    tracer.startSpan('shutdown-probe').end();
    const shutdown = stop!();
    expect(stop!()).toBe(shutdown);
    await shutdown;
    expect(exports).toHaveLength(2);
    expect(exports[1]?.body.includes('shutdown-probe')).toBe(true);
  });

  it('uses the trace-specific URL and absorbs a rejected export during shutdown', async () => {
    const { exports, endpoint } = await listen(400);
    vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', `${endpoint}/base`);
    vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', `${endpoint}/direct`);
    vi.stubEnv('OTEL_BSP_SCHEDULE_DELAY', '10000');
    stop = startTelemetry('traceai-worker');
    expect(stop).toBeTypeOf('function');

    trace.getTracer('traceai-test').startSpan('rejected-probe').end();
    await expect(stop!()).resolves.toBeUndefined();
    expect(exports.map(({ path }) => path)).toEqual(['/direct']);
  });
});
