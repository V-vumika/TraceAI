import { gzipSync } from 'node:zlib';
import { createIngestMetrics } from '@traceai/telemetry/metrics';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { exportRequest, jsonType, protobufType, type TraceBatch } from './otlp';
import { createIngestServer } from './server';
import { createTraceBuffer, TraceBufferFullError, type TraceSource } from './trace-buffer';

const internalToken = 'fixture-service-token';
const workspaceKey = 'traceai_' + 'a'.repeat(43);
const resolveWorkspaceKey = vi.fn(async (key: string) =>
  key === workspaceKey ? 'fixture-workspace' : undefined,
);
const onBatch = vi.fn<(batch: TraceBatch, source: TraceSource) => void>();
const loadModelPricing = vi.fn(async () => [{
  provider: 'openai',
  model: 'served-model',
  effectiveFrom: '2025-12-01',
  inputPer1m: '2',
  outputPer1m: '4',
}]);
const span = {
  traceId: '7B2819DB126BDB5ACA27A2089F7F4FF3',
  spanId: '0A7E3BA732CFD2EB',
  name: 'workflow.step',
  startTimeUnixNano: '1764870055000100000',
  endTimeUnixNano: '1764870055000200000',
  attributes: [{ key: 'gen_ai.usage.input_tokens', value: { intValue: '4' } }],
};

function batch(spans: unknown[]) {
  return { resourceSpans: [{ scopeSpans: [{ spans }] }] };
}

let app: ReturnType<typeof createIngestServer>;
let metrics: ReturnType<typeof createIngestMetrics>;

beforeEach(() => {
  resolveWorkspaceKey.mockClear();
  onBatch.mockClear();
  loadModelPricing.mockClear();
  metrics = createIngestMetrics(async () => 0);
  app = createIngestServer({ internalToken, resolveWorkspaceKey, loadModelPricing, onBatch, bodyLimit: 1024, metrics });
});

afterEach(async () => app.close());

function send(payload: string | Buffer, type: string, token = internalToken, encoding?: string) {
  return app.inject({
    method: 'POST',
    url: '/v1/traces',
    headers: {
      'content-type': type,
      ...(token && { authorization: 'Bearer ' + token }),
      ...(encoding && { 'content-encoding': encoding }),
    },
    payload,
  });
}

it('authenticates the service token before looking up a workspace key', async () => {
  const response = await send(JSON.stringify(batch([span])), 'application/json; charset=utf-8');
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toMatch(/^application\/json/);
  expect(response.json()).toEqual({});
  expect(resolveWorkspaceKey).not.toHaveBeenCalled();
  expect(loadModelPricing).not.toHaveBeenCalled();
});

it('adds the estimated cost to the redacted batch without changing the OTLP response', async () => {
  const attributes = [
    { key: 'gen_ai.provider.name', value: { stringValue: 'openai' } },
    { key: 'gen_ai.request.model', value: { stringValue: 'requested-alias' } },
    { key: 'gen_ai.response.model', value: { stringValue: 'served-model' } },
    { key: 'gen_ai.usage.input_tokens', value: { intValue: '1000' } },
    { key: 'gen_ai.usage.output_tokens', value: { intValue: 250 } },
    { key: 'contact', value: { stringValue: 'alice@example.test' } },
    { key: 'traceai.cost.usd', value: { doubleValue: 999 } },
  ];
  const response = await send(JSON.stringify(batch([{ ...span, attributes }])), jsonType);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({});
  expect(onBatch).toHaveBeenCalledExactlyOnceWith(batch([{ ...span, attributes: [
    ...attributes.slice(0, 5),
    { key: 'contact', value: { stringValue: '[REDACTED]' } },
    { key: 'traceai.cost.usd', value: { doubleValue: 0.003 } },
  ] }]), { kind: 'internal' });
});

it('accepts a workspace key looked up by the server', async () => {
  const response = await send(JSON.stringify(batch([span])), jsonType, workspaceKey);
  expect(response.statusCode).toBe(200);
  expect(resolveWorkspaceKey).toHaveBeenCalledExactlyOnceWith(workspaceKey);
  expect(onBatch).toHaveBeenCalledExactlyOnceWith(batch([span]), {
    kind: 'workspace', workspaceId: 'fixture-workspace',
  });
});

it('returns only the requested redacted content from an internal offloaded batch', async () => {
  const objects = new Map<string, Buffer>();
  const getPayload = vi.fn(async (_bucket: string, key: string) => {
    const payload = objects.get(key);
    if (!payload) throw new Error('Fixture object missing');
    return payload;
  });
  await app.close();
  app = createIngestServer({
    internalToken, resolveWorkspaceKey, getPayload,
    onBatch: createTraceBuffer({
      redis: { eval: vi.fn().mockResolvedValue('1-0'), xlen: vi.fn().mockResolvedValue(0) },
      storage: { bucket: 'test-traces', put: async (key, buffer) => { objects.set(key, buffer); } },
      offloadBytes: 1,
    }),
  });
  const attributes = [
    { key: 'gen_ai.input.messages', value: { stringValue: 'Contact alice@example.test' } },
    { key: 'gen_ai.output.messages', value: { stringValue: 'Done' } },
    { key: 'traceai.private.fixture', value: { stringValue: 'other metadata' } },
  ];
  const payload = JSON.stringify(batch([{ ...span, attributes }]));
  expect((await send(payload, jsonType)).statusCode).toBe(200);
  expect((await send(payload, jsonType, workspaceKey)).statusCode).toBe(200);
  const [internalKey, workspaceKeyRef] = [...objects.keys()];
  const location = { bucket: 'test-traces', key: internalKey, traceId: span.traceId.toLowerCase(), spanId: span.spanId.toLowerCase() };
  const read = (body = location, token = internalToken) => app.inject({
    method: 'POST', url: '/internal/trace-span-content',
    headers: { 'content-type': jsonType, authorization: 'Bearer ' + token }, payload: body,
  });
  expect((await read(location, workspaceKey)).statusCode).toBe(401);
  expect((await read({ ...location, key: 'other-file.json' })).statusCode).toBe(400);
  expect(getPayload).not.toHaveBeenCalled();
  expect((await read({ ...location, key: workspaceKeyRef })).statusCode).toBe(404);
  expect((await read({ ...location, traceId: 'f'.repeat(32) })).statusCode).toBe(404);
  expect((await read({ ...location, spanId: 'f'.repeat(16) })).statusCode).toBe(404);
  const response = await read();
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.json()).toEqual({ input: 'Contact [REDACTED]', output: 'Done' });
});

it('returns a retryable 429 with Retry-After when the stream is full', async () => {
  onBatch.mockImplementationOnce(() => { throw new TraceBufferFullError(); });
  const response = await send(JSON.stringify(batch([span])), jsonType);
  expect(response.statusCode).toBe(429);
  expect(response.headers['retry-after']).toBe('5');
  expect(response.json()).toEqual({ message: 'Trace buffer is full.' });
  const text = await metrics.registry.metrics();
  expect(text).toContain('ingest_spans_received_total 1');
  expect(text).toContain('ingest_spans_dropped_total{reason="buffer_full"} 1');
});

it('returns a generic 503 when buffering fails', async () => {
  onBatch.mockImplementationOnce(() => { throw new Error('private storage details'); });
  const response = await send(JSON.stringify(batch([span])), jsonType);
  expect(response.statusCode).toBe(503);
  expect(response.json()).toEqual({ message: 'Trace buffering is temporarily unavailable.' });
  expect(await metrics.registry.metrics()).toContain('ingest_spans_dropped_total{reason="buffer_error"} 1');
});

it.each(['', 'wrong-token'])('rejects an invalid credential before decoding the payload (%s)', async (token) => {
  const response = await send('not json', jsonType, token);
  expect(response.statusCode).toBe(401);
  expect(response.headers['www-authenticate']).toBe('Bearer');
  expect(response.json().message).toContain('credential');
  expect(onBatch).not.toHaveBeenCalled();
});

it('keeps authentication errors generic when the workspace lookup fails', async () => {
  resolveWorkspaceKey.mockRejectedValueOnce(new Error('private connection details'));
  const response = await send('{}', jsonType, workspaceKey);
  expect(response.statusCode).toBe(503);
  expect(response.body).not.toContain('private connection details');
});

it('accepts empty batches and ignores unknown fields as required by OTLP', async () => {
  expect((await send('{"futureField":true}', jsonType)).statusCode).toBe(200);
  expect((await send(Buffer.alloc(0), protobufType)).statusCode).toBe(200);
});

it('accepts a gzip-compressed Protobuf batch with a Protobuf response', async () => {
  const binarySpan = {
    ...span,
    traceId: Buffer.from(span.traceId, 'hex'),
    spanId: Buffer.from(span.spanId, 'hex'),
    status: { code: 2, message: 'Provider reported 4111 1111 1111 1111' },
  };
  const payload = exportRequest.encode(exportRequest.fromObject(batch([binarySpan]))).finish();
  const response = await send(gzipSync(payload), protobufType, internalToken, 'gzip');
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toBe(protobufType);
  expect(response.rawPayload).toEqual(Buffer.alloc(0));
  expect(onBatch).toHaveBeenCalledExactlyOnceWith(batch([{
    ...binarySpan,
    status: { code: 2, message: 'Provider reported [REDACTED]' },
  }]), { kind: 'internal' });
});

it('hands off only masked trace text and preserves IDs, timestamps, and usage', async () => {
  const payload = JSON.stringify({ resourceSpans: [{
    resource: { attributes: [{ key: 'contact', value: { stringValue: 'alice@example.test' } }] },
    scopeSpans: [{
      scope: { name: 'alice@example.test' },
      spans: [{
        ...span,
        name: 'Call +1 (415) 555-2671',
        attributes: [...span.attributes, {
          key: 'gen_ai.input.messages',
          value: { arrayValue: { values: [{ kvlistValue: { values: [
            { key: 'alice@example.test', value: { stringValue: 'email alice@example.test' } },
            { key: 'bob@example.test', value: { stringValue: 'email bob@example.test' } },
          ] } }] } },
        }],
        events: [{ name: 'alice@example.test', timeUnixNano: span.startTimeUnixNano }],
        links: [{
          traceId: span.traceId,
          spanId: span.spanId,
          attributes: [{ key: 'contact', value: { stringValue: 'bob@example.test' } }],
        }],
      }],
    }],
  }] });

  const response = await send(payload, jsonType, workspaceKey);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({});
  expect(onBatch).toHaveBeenCalledExactlyOnceWith({ resourceSpans: [{
    resource: { attributes: [{ key: 'contact', value: { stringValue: '[REDACTED]' } }] },
    scopeSpans: [{
      scope: { name: '[REDACTED]' },
      spans: [{
        ...span,
        name: 'Call [REDACTED]',
        attributes: [...span.attributes, {
          key: 'gen_ai.input.messages',
          value: { arrayValue: { values: [{ kvlistValue: { values: [
            { key: '[REDACTED]', value: { stringValue: 'email [REDACTED]' } },
            { key: '[REDACTED]#1', value: { stringValue: 'email [REDACTED]' } },
          ] } }] } },
        }],
        events: [{ name: '[REDACTED]', timeUnixNano: span.startTimeUnixNano }],
        links: [{
          traceId: span.traceId,
          spanId: span.spanId,
          attributes: [{ key: 'contact', value: { stringValue: '[REDACTED]' } }],
        }],
      }],
    }],
  }] }, { kind: 'workspace', workspaceId: 'fixture-workspace' });
});

it('returns an OTLP Status message for malformed Protobuf', async () => {
  const response = await send(Buffer.from([0x0a, 0x02, 0x01]), protobufType);
  expect(response.statusCode).toBe(400);
  expect(response.headers['content-type']).toBe(protobufType);
  expect(response.rawPayload.includes('Invalid OTLP trace batch.')).toBe(true);
});

it.each([
  ['malformed JSON', '['],
  ['invalid envelope', '{"resourceSpans":"invalid"}'],
  ['invalid trace ID', JSON.stringify(batch([{ ...span, traceId: '0'.repeat(32) }]))],
  ['invalid parent ID', JSON.stringify(batch([{ ...span, parentSpanId: 'not-an-id' }]))],
  ['invalid enum', JSON.stringify(batch([{ ...span, kind: 'SPAN_KIND_CLIENT' }]))],
  ['reversed timestamps', JSON.stringify(batch([{ ...span, endTimeUnixNano: span.startTimeUnixNano.slice(0, -1) }]))],
  ['invalid attributes', JSON.stringify(batch([{ ...span, attributes: [{ key: 'count', value: { intValue: 'wrong' } }] }]))],
])('rejects %s with a generic JSON Status message', async (_label, payload) => {
  const response = await send(payload, jsonType);
  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ message: 'Invalid OTLP trace batch.' });
  expect(onBatch).not.toHaveBeenCalled();
});

it('rejects unsupported media or encodings and malformed gzip', async () => {
  expect((await send('{}', 'text/plain')).statusCode).toBe(415);
  expect((await send('{}', jsonType, internalToken, 'deflate')).statusCode).toBe(415);
  expect((await send('not gzip', jsonType, internalToken, 'gzip')).statusCode).toBe(400);
});

it('limits body size both on receipt and after decompression', async () => {
  const largeBatch = JSON.stringify(batch([{ ...span, name: 'a'.repeat(4096) }]));
  const compressed = gzipSync(largeBatch);
  expect(compressed.length).toBeLessThan(1024);
  expect((await send(largeBatch, jsonType)).statusCode).toBe(413);
  expect((await send(compressed, jsonType, internalToken, 'gzip')).statusCode).toBe(413);
});
