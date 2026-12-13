import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { TraceBatch } from './otlp';

export const traceStreamKey = 'spans:stream';
export const defaultStreamLimit = 10_000;
export const defaultOffloadBytes = 32 * 1024;
export const traceRetryAfterSeconds = 5;

export type TraceSource = { kind: 'internal' } | { kind: 'workspace'; workspaceId: string };

type ObjectStorage = {
  bucket: string;
  put(key: string, body: Buffer): Promise<void>;
};

export function traceBatchKey(payload: Buffer, source: TraceSource) {
  const hash = createHash('sha256').update(JSON.stringify(source)).update(payload).digest('hex');
  return `trace-batches/${hash}.json`;
}

export class TraceBufferFullError extends Error {}

const appendUnlessFull = `
  if redis.call('XLEN', KEYS[1]) >= tonumber(ARGV[1]) then
    return 0
  end
  return redis.call('XADD', KEYS[1], '*', unpack(ARGV, 2))
`;

function serialize(batch: TraceBatch) {
  return Buffer.from(JSON.stringify(batch, function (this: Record<string, unknown>, key, value: unknown) {
    // Look at the original value because Buffer invokes toJSON before the replacer.
    const original = this[key];
    if (original instanceof Uint8Array) {
      return Buffer.from(original).toString(key === 'bytesValue' ? 'base64' : 'hex');
    }
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
    return value;
  }));
}

export function createTraceBuffer({
  redis,
  storage,
  streamLimit = defaultStreamLimit,
  offloadBytes = defaultOffloadBytes,
}: {
  redis: Pick<Redis, 'eval' | 'xlen'>;
  storage: ObjectStorage;
  streamLimit?: number;
  offloadBytes?: number;
}) {
  return async (batch: TraceBatch, source: TraceSource) => {
    if (!batch.resourceSpans?.some((resource) =>
      resource.scopeSpans?.some((scope) => scope.spans?.length),
    )) return;

    const payload = serialize(batch);
    const fields = ['source', source.kind];
    if (source.kind === 'workspace') fields.push('workspace_id', source.workspaceId);

    if (payload.length > offloadBytes) {
      // Avoid an upload when the stream is already full. The append rechecks atomically.
      if ((await redis.xlen(traceStreamKey)) >= streamLimit) throw new TraceBufferFullError();
      const key = traceBatchKey(payload, source);
      await storage.put(key, payload);
      fields.push('payload_ref', key, 'payload_bucket', storage.bucket);
    } else {
      fields.push('payload', payload.toString('utf8'));
    }

    const result = await redis.eval(appendUnlessFull, 1, traceStreamKey, streamLimit, ...fields);
    if (result === 0) throw new TraceBufferFullError();
    if (typeof result !== 'string') throw new Error('Unexpected trace stream append result.');
  };
}
