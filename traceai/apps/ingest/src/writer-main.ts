import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { z } from 'zod';
import { createClickHouseInserter } from './clickhouse-writer';
import { openTraceStorage } from './storage-config';
import { createTraceRowLoader } from './trace-rows';
import { createTraceWriter } from './trace-writer';

const require = createRequire(import.meta.url);
const { client, readTraceRuns } = require('@traceai/db') as typeof import('@traceai/db');
const env = z.object({
  CLICKHOUSE_URL: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]).optional(),
  CLICKHOUSE_HOST: z.string().min(1).default('127.0.0.1'),
  CLICKHOUSE_HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(8123),
  CLICKHOUSE_USER: z.string().min(1).default('traceai'),
  CLICKHOUSE_PASSWORD: z.string().default('traceai'),
}).parse(process.env);

const warn = (message: string) => console.warn(message);
const { redis, storage } = openTraceStorage(process.env, () => warn('Trace writer Redis connection failed.'));
const writer = createTraceWriter({
  redis,
  consumer: `${hostname()}-${randomUUID()}`,
  loadRows: createTraceRowLoader({ getPayload: storage.get, lookupRuns: readTraceRuns }),
  insert: createClickHouseInserter({
    endpoint: env.CLICKHOUSE_URL || `http://${env.CLICKHOUSE_HOST}:${env.CLICKHOUSE_HTTP_PORT}`,
    user: env.CLICKHOUSE_USER,
    password: env.CLICKHOUSE_PASSWORD,
  }),
  warn,
});
const shutdown = new AbortController();
const stop = () => shutdown.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  await writer.run(shutdown.signal);
} finally {
  redis.disconnect();
  storage.close();
  await client.end();
}
