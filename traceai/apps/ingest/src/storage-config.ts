import { Redis } from 'ioredis';
import { z } from 'zod';
import { createObjectStorage } from './object-storage';

const storageSchema = z.object({
  REDIS_URL: z.union([z.literal(''), z.url({ protocol: /^rediss?$/ })]).optional(),
  REDIS_HOST: z.string().default('127.0.0.1'),
  REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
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
);

export function openTraceStorage(input: NodeJS.ProcessEnv, warn: () => void) {
  const env = storageSchema.parse(input);
  const redisOptions = {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    autoResendUnfulfilledCommands: false,
    commandTimeout: 2_000,
  };
  const redis = env.REDIS_URL
    ? new Redis(env.REDIS_URL, redisOptions)
    : new Redis({ ...redisOptions, host: env.REDIS_HOST, port: env.REDIS_PORT });
  redis.on('error', warn);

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
  return { redis, storage };
}
