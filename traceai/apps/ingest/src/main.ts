import { createRequire } from 'node:module';
import { createIngestMetrics, startMetricsServer } from '@traceai/telemetry/metrics';
import { z } from 'zod';
import { createIngestServer, defaultBodyLimit } from './server';
import { openTraceStorage } from './storage-config';
import { createTraceBuffer, defaultOffloadBytes, defaultStreamLimit, traceStreamKey } from './trace-buffer';

const require = createRequire(import.meta.url);
const { apiKeyWorkspace, client, readModelPricing } = require('@traceai/db') as typeof import('@traceai/db');

const env = z.object({
  INGEST_HOST: z.string().min(1).default('127.0.0.1'),
  INGEST_PORT: z.coerce.number().int().min(1).max(65535).default(4318),
  INGEST_BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(defaultBodyLimit),
  INGEST_INTERNAL_TOKEN: z.string().optional(),
  INGEST_REDACTION_RULES: z.string().optional(),
  SPAN_STREAM_MAX_LENGTH: z.coerce.number().int().positive().default(defaultStreamLimit),
  SPAN_PAYLOAD_OFFLOAD_BYTES: z.coerce.number().int().positive().default(defaultOffloadBytes),
}).parse(process.env);

const { redis, storage } = openTraceStorage(process.env, () => {
  console.warn('Trace buffer Redis connection failed');
});
const metrics = createIngestMetrics(async () => {
  const [oldest] = await redis.xrange(traceStreamKey, '-', '+', 'COUNT', 1);
  if (!oldest) return 0;
  const timestamp = Number(oldest[0].split('-')[0]);
  return Math.max(0, (Date.now() - timestamp) / 1000);
});
const metricsServer = startMetricsServer(metrics, Number(process.env.INGEST_METRICS_PORT ?? 9403), process.env.METRICS_HOST);

const app = createIngestServer({
  metrics,
  internalToken: env.INGEST_INTERNAL_TOKEN,
  resolveWorkspaceKey: apiKeyWorkspace,
  bodyLimit: env.INGEST_BODY_LIMIT_BYTES,
  redactionRules: env.INGEST_REDACTION_RULES,
  loadModelPricing: readModelPricing,
  getPayload: storage.get,
  onBatch: createTraceBuffer({
    redis,
    storage,
    streamLimit: env.SPAN_STREAM_MAX_LENGTH,
    offloadBytes: env.SPAN_PAYLOAD_OFFLOAD_BYTES,
  }),
  logger: true,
});
app.addHook('onClose', async () => {
  metricsServer.close();
  redis.disconnect();
  storage.close();
  await client.end();
});

try {
  await app.listen({ host: env.INGEST_HOST, port: env.INGEST_PORT });
  const close = () => {
    app.close().catch(() => {
      app.log.error('Trace ingest could not shut down cleanly');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
} catch (error) {
  app.log.error(error, 'Trace ingest could not start');
  await app.close();
  process.exitCode = 1;
}
