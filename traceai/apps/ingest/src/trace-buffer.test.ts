import { expect, it, vi } from 'vitest';
import { createTraceBuffer, defaultOffloadBytes, traceStreamKey, TraceBufferFullError } from './trace-buffer';
import type { TraceBatch } from './otlp';

const scope = { kind: 'workspace', workspaceId: 'workspace-1' } as const;

function makeBatch(name = 'workflow.step'): TraceBatch {
  return {
    resourceSpans: [{ scopeSpans: [{ spans: [{
      traceId: '7b2819db126b4b5a8a27a2089f7f4ff3',
      spanId: '0a7e3ba732cfd2eb',
      startTimeUnixNano: '1764870055000100000',
      endTimeUnixNano: '1764870055000200000',
      name,
    }] }] }],
  };
}

function fixture() {
  const redis = { eval: vi.fn(async (): Promise<string | number> => '123-0'), xlen: vi.fn(async () => 0) };
  const storage = { bucket: 'trace-test', put: vi.fn(async (_key: string, _body: Buffer) => undefined) };
  return { redis, storage };
}

it('keeps an exactly 32 KiB payload inline and retains the authenticated workspace', async () => {
  const { redis, storage } = fixture();
  const emptySize = Buffer.byteLength(JSON.stringify(makeBatch('')));
  const batch = makeBatch('x'.repeat(defaultOffloadBytes - emptySize));
  await createTraceBuffer({ redis, storage })(batch, scope);
  expect(storage.put).not.toHaveBeenCalled();
  expect(redis.eval).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("redis.call('XADD'"), 1, traceStreamKey, 10_000,
    'source', 'workspace', 'workspace_id', 'workspace-1', 'payload', JSON.stringify(batch),
  );
});

it('offloads by UTF-8 byte length and records a stable object reference', async () => {
  const { redis, storage } = fixture();
  const batch = makeBatch('é'.repeat(17_000));
  const buffer = createTraceBuffer({ redis, storage });
  await buffer(batch, scope);
  await buffer(batch, scope);
  const key = storage.put.mock.calls[0]?.[0];
  expect(key).toMatch(/^trace-batches\/[a-f0-9]{64}\.json$/);
  expect(storage.put).toHaveBeenNthCalledWith(2, key, Buffer.from(JSON.stringify(batch)));
  expect(redis.eval).toHaveBeenNthCalledWith(
    1, expect.any(String), 1, traceStreamKey, 10_000,
    'source', 'workspace', 'workspace_id', 'workspace-1', 'payload_ref', key, 'payload_bucket', 'trace-test',
  );
});

it('serializes Protobuf IDs, bytes, and nonfinite doubles as OTLP JSON', async () => {
  const { redis, storage } = fixture();
  const batch = makeBatch();
  const span = batch.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0];
  if (!span) throw new Error('Missing test span.');
  const traceId = span.traceId;
  const spanId = span.spanId;
  span.traceId = Buffer.from(String(traceId), 'hex');
  span.spanId = new Uint8Array(Buffer.from(String(spanId), 'hex'));
  span.attributes = [
    { key: 'data', value: { bytesValue: Buffer.from([1, 2, 3]) } },
    { key: 'amount', value: { doubleValue: Infinity } },
  ];
  await createTraceBuffer({ redis, storage })(batch, { kind: 'internal' });
  expect(redis.eval).toHaveBeenCalledExactlyOnceWith(
    expect.any(String), 1, traceStreamKey, 10_000, 'source', 'internal', 'payload',
    JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{
      ...span, traceId, spanId, attributes: [
        { key: 'data', value: { bytesValue: 'AQID' } },
        { key: 'amount', value: { doubleValue: 'Infinity' } },
      ],
    }] }] }] }),
  );
});

it('skips empty batches and applies both backpressure checks', async () => {
  const { redis, storage } = fixture();
  const buffer = createTraceBuffer({ redis, storage, streamLimit: 1 });
  await buffer({}, scope);
  expect(redis.eval).not.toHaveBeenCalled();

  redis.xlen.mockResolvedValueOnce(1);
  await expect(buffer(makeBatch('x'.repeat(33_000)), scope)).rejects.toBeInstanceOf(TraceBufferFullError);
  expect(storage.put).not.toHaveBeenCalled();
  expect(redis.eval).not.toHaveBeenCalled();

  redis.eval.mockResolvedValueOnce(0);
  await expect(buffer(makeBatch(), scope)).rejects.toBeInstanceOf(TraceBufferFullError);
});

it('leaves the stream untouched if the object upload fails', async () => {
  const { redis, storage } = fixture();
  storage.put.mockRejectedValueOnce(new Error('object storage unavailable'));
  await expect(createTraceBuffer({ redis, storage })(makeBatch('x'.repeat(33_000)), scope))
    .rejects.toThrow('object storage unavailable');
  expect(redis.eval).not.toHaveBeenCalled();
});
