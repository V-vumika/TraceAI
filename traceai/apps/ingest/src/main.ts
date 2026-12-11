import { createRequire } from 'node:module';
import { z } from 'zod';
import { createIngestServer, defaultBodyLimit } from './server';

const require = createRequire(import.meta.url);
const { apiKeyWorkspace, client, readModelPricing } = require('@traceai/db') as typeof import('@traceai/db');

const env = z.object({
  INGEST_HOST: z.string().min(1).default('127.0.0.1'),
  INGEST_PORT: z.coerce.number().int().min(1).max(65535).default(4318),
  INGEST_BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(defaultBodyLimit),
  INGEST_INTERNAL_TOKEN: z.string().optional(),
  INGEST_REDACTION_RULES: z.string().optional(),
}).parse(process.env);

const app = createIngestServer({
  internalToken: env.INGEST_INTERNAL_TOKEN,
  resolveWorkspaceKey: apiKeyWorkspace,
  bodyLimit: env.INGEST_BODY_LIMIT_BYTES,
  redactionRules: env.INGEST_REDACTION_RULES,
  loadModelPricing: readModelPricing,
  logger: true,
});
app.addHook('onClose', () => client.end());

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
