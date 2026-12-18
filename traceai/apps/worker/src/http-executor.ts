import { lookup } from 'node:dns';
import { request as httpRequest, validateHeaderName, validateHeaderValue } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { ExecContext } from '@traceai/engine';
import type { httpConfig } from '@traceai/nodes';
import { SpanKind, withSpan, type Span } from '@traceai/telemetry/spans';
import ipaddr from 'ipaddr.js';
import { classifyExecutionError, NodeExecutionError, traceFailureSummary } from './execution-error';

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const globalIpv6Prefix = ipaddr.IPv6.parse('2000::');
const retryableConnectionCodes = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
]);
const managedHeaders = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'expect',
  'trailer',
  'te',
]);

function isRetryableConnectionError(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.some(isRetryableConnectionError);
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && retryableConnectionCodes.has(code);
}

function isPublicAddress(address: string): boolean {
  if (!isIP(address) || address.includes('%') || address === '168.63.129.16') return false;
  const parsed = ipaddr.parse(address);
  if (parsed.range() !== 'unicast') return false;
  return parsed instanceof ipaddr.IPv4 || parsed.match(globalIpv6Prefix, 3);
}

const publicLookup: LookupFunction = (host, options, callback) => {
  lookup(host, { all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family;
    const candidates = family ? addresses.filter((answer) => answer.family === family) : addresses;
    const first = candidates[0];
    if (
      !first ||
      addresses.some(({ address, family }) => isIP(address) !== family || !isPublicAddress(address))
    ) {
      return callback(
        new NodeExecutionError('invalid-config', 'The HTTP host must resolve to public addresses.'),
        '',
        0,
      );
    }
    // Pass only checked addresses to the connector. Keep the URL hostname for Host and TLS.
    if (options.all) callback(null, candidates);
    else callback(null, first.address, first.family);
  });
};

function readUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new NodeExecutionError('invalid-config', 'The HTTP URL is invalid.');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw new NodeExecutionError(
      'invalid-config',
      'Use an HTTP or HTTPS URL without embedded credentials.',
    );
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) {
    throw new NodeExecutionError('invalid-config', 'The HTTP host must use a public address.');
  }
  return url;
}

function readHeaders(value: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const entries: [string, string][] = [];
    for (const [name, value] of Object.entries(parsed)) {
      const lowerName = name.toLowerCase();
      if (
        typeof value !== 'string' ||
        managedHeaders.has(lowerName) ||
        lowerName.startsWith('proxy-')
      ) {
        throw new Error();
      }
      validateHeaderName(name);
      validateHeaderValue(name, value);
      entries.push([lowerName, value]);
    }
    return Object.fromEntries(entries);
  } catch {
    throw new NodeExecutionError(
      'invalid-config',
      'HTTP headers must be a JSON object with valid string values.',
    );
  }
}

type HttpConfig = ReturnType<typeof httpConfig.parse>;

function prepareHttpRequest(config: HttpConfig, idempotencyKey: string) {
  const url = readUrl(config.url);
  const headers = readHeaders(config.headers);
  if (config.idempotencyKey) {
    try {
      validateHeaderValue('Idempotency-Key', config.idempotencyKey);
    } catch {
      throw new NodeExecutionError(
        'invalid-config',
        'The HTTP idempotency key is not a valid header value.',
      );
    }
    headers['idempotency-key'] = config.idempotencyKey;
  } else if (config.method !== 'GET') {
    headers['idempotency-key'] ??= idempotencyKey;
  }
  return { url, headers };
}

export function mockHttp(config: HttpConfig, idempotencyKey: string) {
  prepareHttpRequest(config, idempotencyKey);
  return { status: 200, headers: {}, body: null };
}

export async function executeHttp(config: HttpConfig, context: ExecContext) {
  const { url, headers } = prepareHttpRequest(config, context.idempotencyKey);

  return withSpan('http.client', {
    kind: SpanKind.CLIENT,
    attributes: { 'http.request.method': config.method },
  }, async (span) => {
    try {
      return await sendHttp(config, url, headers, context.signal, span);
    } catch (error) {
      const failure = classifyExecutionError(error, context.signal);
      span.setAttributes({ 'error.type': failure.code, 'error.message': traceFailureSummary(failure) });
      throw error;
    }
  });
}

async function sendHttp(
  config: HttpConfig,
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
  span: Span,
) {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const body = config.method === 'GET' ? '' : config.body;
  if (body) headers['content-length'] = String(Buffer.byteLength(body));
  try {
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const request = send(
        url,
        {
          method: config.method,
          headers,
          signal,
          lookup: publicLookup,
          agent: false,
        },
        resolve,
      );
      request.once('error', reject);
      request.once('upgrade', (_response, socket) => {
        socket.destroy();
        reject(new NodeExecutionError('http-error', 'HTTP protocol upgrades are unsupported.'));
      });
      request.end(body);
    });
    const status = response.statusCode ?? 0;
    if (response.statusCode !== undefined) span.setAttribute('http.response.status_code', response.statusCode);
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new NodeExecutionError(
        'http-error',
        `HTTP request failed (${status}).`,
        status === 408 || status === 425 || status === 429 || (status >= 500 && status < 600),
        { status, retryAfter: response.headers['retry-after'] },
      );
    }

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_RESPONSE_BYTES)
        throw new NodeExecutionError('http-error', 'HTTP response exceeds 10 MiB.');
      chunks.push(bytes);
    }
    const text = Buffer.concat(chunks, size).toString('utf8');
    const contentType = response.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    let output: unknown = text;
    if (text && (contentType === 'application/json' || contentType?.endsWith('+json'))) {
      try {
        output = JSON.parse(text);
      } catch {
        throw new NodeExecutionError('http-error', 'The HTTP response contains invalid JSON.', false, {
          reason: 'invalid-json',
        });
      }
    }
    return { status, headers: response.headers, body: output };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof NodeExecutionError) throw error;
    throw new NodeExecutionError(
      'http-error',
      'The HTTP connection failed.',
      isRetryableConnectionError(error),
    );
  }
}
