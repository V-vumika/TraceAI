import { createHash, timingSafeEqual } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from 'fastify';
import type { createIngestMetrics } from '@traceai/telemetry/metrics';
import { z } from 'zod';
import { encodeOtlpError, jsonType, parseTraceBatch, protobufType, type TraceBatch } from './otlp';
import { createPiiRedactor, redactTraceBatch } from './redaction';
import { createTraceCostEnricher, type LoadModelPricing } from './model-pricing';
import { traceBatchKey, TraceBufferFullError, traceRetryAfterSeconds, type TraceSource } from './trace-buffer';
import { readTraceBatchSpanContent } from './trace-rows';

const route = '/v1/traces';
export const defaultBodyLimit = 4 * 1024 * 1024;
const decompress = promisify(gunzip);

type Options = {
  internalToken?: string;
  resolveWorkspaceKey: (token: string) => Promise<string | undefined>;
  bodyLimit?: number;
  logger?: boolean;
  redactionRules?: string;
  loadModelPricing?: LoadModelPricing;
  onBatch?: (batch: TraceBatch, source: TraceSource) => void | Promise<void>;
  getPayload?: (bucket: string, key: string) => Promise<Buffer>;
  metrics?: Pick<ReturnType<typeof createIngestMetrics>, 'received' | 'dropped'>;
};

const payloadLocation = z.strictObject({
  bucket: z.string().min(1).max(255),
  key: z.string().regex(/^trace-batches\/[0-9a-f]{64}\.json$/),
  traceId: z.string().regex(/^[0-9a-f]{32}$/),
  spanId: z.string().regex(/^[0-9a-f]{16}$/),
});

function bearerToken(request: FastifyRequest) {
  return /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.authorization ?? '')?.[1];
}

function contentType(request: FastifyRequest) {
  const type = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  return type === protobufType || type === jsonType ? type : undefined;
}

function sendError(request: FastifyRequest, reply: FastifyReply, code: number, message: string) {
  const type = contentType(request);
  reply.code(code);
  if (type === protobufType) return reply.type(type).send(encodeOtlpError(message));
  if (type === jsonType) return reply.type(type).send({ message });
  return reply.type('application/problem+json').send({
    type: 'about:blank',
    title: STATUS_CODES[code],
    status: code,
    detail: message,
    instance: route,
  });
}

function digest(token: string) {
  return createHash('sha256').update(token).digest();
}

export function createIngestServer({
  internalToken,
  resolveWorkspaceKey,
  bodyLimit = defaultBodyLimit,
  logger = false,
  redactionRules,
  loadModelPricing = async () => [],
  onBatch,
  getPayload,
  metrics,
}: Options) {
  const configuredToken = internalToken?.trim();
  const internalDigest = configuredToken ? digest(configuredToken) : undefined;
  const redact = createPiiRedactor(redactionRules);
  const sources = new WeakMap<FastifyRequest, TraceSource>();
  const app = Fastify({
    bodyLimit,
    logger,
    logController: new LogController({ disableRequestLogging: true }),
  });
  const enrichCosts = createTraceCostEnricher(loadModelPricing, () => {
    app.log.warn('Could not refresh trace model prices');
  });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser([jsonType, protobufType], { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });
  app.setErrorHandler((error, request, reply) => {
    const statusCode = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
    const code = typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500
      ? statusCode
      : 500;
    if (code === 500) request.log.error('Trace ingest request failed');
    return sendError(request, reply, code, STATUS_CODES[code] ?? 'Trace ingest request failed.');
  });

  app.post(route, {
    onRequest: async (request, reply) => {
      const token = bearerToken(request);
      if (token && internalDigest && timingSafeEqual(internalDigest, digest(token))) {
        sources.set(request, { kind: 'internal' });
        return;
      }
      if (token) {
        try {
          const workspaceId = await resolveWorkspaceKey(token);
          if (workspaceId) {
            sources.set(request, { kind: 'workspace', workspaceId });
            return;
          }
        } catch {
          request.log.error('Trace ingest workspace key lookup failed');
          return sendError(request, reply, 503, 'Trace authentication is temporarily unavailable.');
        }
      }
      reply.header('WWW-Authenticate', 'Bearer');
      return sendError(request, reply, 401, 'A valid trace ingest credential is required.');
    },
  }, async (request, reply) => {
    const type = contentType(request);
    const encoding = request.headers['content-encoding']?.trim().toLowerCase();
    if (!type || (encoding && encoding !== 'identity' && encoding !== 'gzip')) {
      return sendError(request, reply, 415, 'Use OTLP JSON or protobuf with identity or gzip encoding.');
    }

    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    let batch: TraceBatch | undefined;
    try {
      const input = encoding === 'gzip' ? await decompress(body, { maxOutputLength: bodyLimit }) : body;
      batch = parseTraceBatch(type, input);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE') {
        return sendError(request, reply, 413, 'Trace batch exceeds the body size limit.');
      }
      return sendError(request, reply, 400, 'Invalid OTLP trace batch.');
    }
    if (!batch) return sendError(request, reply, 400, 'Invalid OTLP trace batch.');

    const source = sources.get(request);
    if (!source) return sendError(request, reply, 500, 'Trace ingest request failed.');
    const spanCount = batch.resourceSpans?.reduce((total, resource) =>
      total + (resource.scopeSpans?.reduce((count, scope) => count + (scope.spans?.length ?? 0), 0) ?? 0), 0) ?? 0;
    metrics?.received.inc(spanCount);
    redactTraceBatch(batch, redact);
    await enrichCosts(batch);
    try {
      await onBatch?.(batch, source);
    } catch (error) {
      if (error instanceof TraceBufferFullError) {
        metrics?.dropped.inc({ reason: 'buffer_full' }, spanCount);
        reply.header('Retry-After', traceRetryAfterSeconds);
        return sendError(request, reply, 429, 'Trace buffer is full.');
      }
      metrics?.dropped.inc({ reason: 'buffer_error' }, spanCount);
      request.log.warn('Could not buffer trace batch');
      return sendError(request, reply, 503, 'Trace buffering is temporarily unavailable.');
    }
    return reply.type(type).send(type === protobufType ? Buffer.alloc(0) : {});
  });

  app.post('/internal/trace-span-content', {
    bodyLimit: 4_096,
    onRequest: async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const token = bearerToken(request);
      if (!token || !internalDigest || !timingSafeEqual(internalDigest, digest(token))) {
        return reply.code(401).send({ message: 'A valid internal credential is required.' });
      }
    },
  }, async (request, reply) => {
    let decoded: unknown;
    try {
      if (Buffer.isBuffer(request.body) && contentType(request) === jsonType) {
        decoded = JSON.parse(request.body.toString('utf8'));
      }
    } catch {
      return reply.code(400).send({ message: 'Invalid trace span location.' });
    }
    const location = payloadLocation.safeParse(decoded);
    if (!location.success) return reply.code(400).send({ message: 'Invalid trace span location.' });
    if (!getPayload) return reply.code(503).send({ message: 'Trace payload storage is unavailable.' });
    try {
      const { bucket, key, traceId, spanId } = location.data;
      const payload = await getPayload(bucket, key);
      if (traceBatchKey(payload, { kind: 'internal' }) === key) {
        const content = readTraceBatchSpanContent(payload, traceId, spanId);
        if (content) return content;
      }
      return reply.code(404).send({ message: 'Trace span content was not found.' });
    } catch {
      request.log.warn('Could not read trace span content');
      return reply.code(503).send({ message: 'Trace payload storage is unavailable.' });
    }
  });
  return app;
}
