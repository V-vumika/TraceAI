import { createHash, timingSafeEqual } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from 'fastify';
import { encodeOtlpError, jsonType, parseTraceBatch, protobufType, type TraceBatch } from './otlp';
import { createPiiRedactor, redactTraceBatch } from './redaction';
import { createTraceCostEnricher, type LoadModelPricing } from './model-pricing';
import { TraceBufferFullError, traceRetryAfterSeconds, type TraceSource } from './trace-buffer';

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
};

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
      const token = /^Bearer[ \t]+([^\s,]+)$/i.exec(request.headers.authorization ?? '')?.[1];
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

    redactTraceBatch(batch, redact);
    await enrichCosts(batch);
    const source = sources.get(request);
    if (!source) return sendError(request, reply, 500, 'Trace ingest request failed.');
    try {
      await onBatch?.(batch, source);
    } catch (error) {
      if (error instanceof TraceBufferFullError) {
        reply.header('Retry-After', traceRetryAfterSeconds);
        return sendError(request, reply, 429, 'Trace buffer is full.');
      }
      request.log.warn('Could not buffer trace batch');
      return sendError(request, reply, 503, 'Trace buffering is temporarily unavailable.');
    }
    return reply.type(type).send(type === protobufType ? Buffer.alloc(0) : {});
  });
  return app;
}
