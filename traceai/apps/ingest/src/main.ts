import { createRequire } from 'node:module';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { createObjectStorage } from './object-storage';
import { createIngestServer, defaultBodyLimit } from './server';
import { createTraceBuffer, defaultOffloadBytes, defaultStreamLimit } from './trace-buffer';

const require = createRequire(import.meta.url);
const { apiKeyWorkspace, client, readModelPricing } = require('@traceai/db') as typeof import('@traceai/db');

const env = z.object({
  INGEST_HOST: z.string().min(1).default('127.0.0.1'),
  INGEST_PORT: z.coerce.number().int().min(1).max(65535).default(4318),
  INGEST_BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(defaultBodyLimit),
  INGEST_INTERNAL_TOKEN: z.string().optional(),
  INGEST_REDACTION_RULES: z.string().optional(),
  REDIS_URL: z.union([z.literal(''), z.url({ protocol: /^rediss?$/ })]).optional(),
  REDIS_HOST: z.string().default('127.0.0.1'),
  REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
  SPAN_STREAM_MAX_LENGTH: z.coerce.number().int().positive().default(defaultStreamLimit),
  SPAN_PAYLOAD_OFFLOAD_BYTES: z.coerce.number().int().positive().default(defaultOffloadBytes),
  S3_ENDPOINT: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]).optional(),
  S3_BUCKET: z.string().trim().optional(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  MINIO_ENDPOINT: z.url({ protocol: /^https?$/ }).default('http://127.0.0.1:9002'),
  MINIO_ROOT_USER: z.string().min(1).default('traceai'),
  MINIO_ROOT_PASSWORD: z.string().min(1).default('traceai123'),
}).refine(
  (env) => Boolean(env.S3_ACCESS_KEY) === Boolean(env.S3_SECRET_KEY),
  'Set both S3_ACCESS_KEY and S3_SECRET_KEY when supplying S3 credentials.',
).parse(process.env);

const redisOptions = {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
  autoResendUnfulfilledCommands: false,
  commandTimeout: 2_000,
};
const redis = env.REDIS_URL
  ? new Redis(env.REDIS_URL, redisOptions)
  : new Redis({ ...redisOptions, host: env.REDIS_HOST, port: env.REDIS_PORT });

const localMinio = !env.S3_ENDPOINT && !env.S3_BUCKET && !env.S3_ACCESS_KEY;
const accessKeyId = localMinio ? env.MINIO_ROOT_USER : env.S3_ACCESS_KEY;
const secretAccessKey = localMinio ? env.MINIO_ROOT_PASSWORD : env.S3_SECRET_KEY;
const storage = createObjectStorage({
  bucket: env.S3_BUCKET || 'traceai-traces',
  endpoint: localMinio ? env.MINIO_ENDPOINT : env.S3_ENDPOINT || undefined,
  region: env.S3_REGION,
  credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
  createBucket: localMinio,
});

const app = createIngestServer({
  internalToken: env.INGEST_INTERNAL_TOKEN,
  resolveWorkspaceKey: apiKeyWorkspace,
  bodyLimit: env.INGEST_BODY_LIMIT_BYTES,
  redactionRules: env.INGEST_REDACTION_RULES,
  loadModelPricing: readModelPricing,
  onBatch: createTraceBuffer({
    redis,
    storage,
    streamLimit: env.SPAN_STREAM_MAX_LENGTH,
    offloadBytes: env.SPAN_PAYLOAD_OFFLOAD_BYTES,
  }),
  logger: true,
});
redis.on('error', () => app.log.warn('Trace buffer Redis connection failed'));
app.addHook('onClose', async () => {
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
