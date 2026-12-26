const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');

function makeBatch(offset, size, now) {
  assert.ok(Number.isSafeInteger(offset) && offset >= 0 && offset % 10 === 0);
  assert.ok(Number.isSafeInteger(size) && size > 0 && size % 10 === 0);
  const spans = Array.from({ length: size }, (_, i) => {
    const id = offset + i + 1;
    const start = BigInt(now - 1000 + i) * 1000000n;
    return {
      traceId: Math.ceil(id / 10)
        .toString(16)
        .padStart(32, '0'),
      spanId: id.toString(16).padStart(16, '0'),
      name: 'benchmark.step',
      startTimeUnixNano: String(start),
      endTimeUnixNano: String(start + 25000000n),
      ...(i % 10 && { parentSpanId: (id - (i % 10)).toString(16).padStart(16, '0') }),
    };
  });
  return JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
}

async function ingest(connection, workspace, total) {
  const fromIngest = createRequire(resolve(__dirname, '../../apps/ingest/package.json'));
  const Redis = fromIngest('ioredis');
  const { createIngestServer } = fromIngest('./src/server.ts');
  const { createTraceWriter } = fromIngest('./src/trace-writer.ts');
  const { createTraceBuffer, traceStreamKey } = fromIngest('./src/trace-buffer.ts');
  const { createTraceRowLoader } = fromIngest('./src/trace-rows.ts');
  const { createClickHouseInserter } = fromIngest('./src/clickhouse-writer.ts');
  const url = new URL(process.env.TRACEAI_BENCH_REDIS_URL);
  assert.ok(
    url.protocol === 'redis:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
      /^\/[1-9]\d*$/.test(url.pathname),
    'Supply an empty local Redis database with nonzero index',
  );
  const redis = new Redis(url.href, { maxRetriesPerRequest: 1, retryStrategy: () => null });
  const reader = redis.duplicate();
  const key = 'traceai_' + randomUUID().replaceAll('-', '') + '00000000000';
  const app = createIngestServer({
    resolveWorkspaceKey: async (token) => (token === key ? workspace : undefined),
    onBatch: createTraceBuffer({
      redis,
      storage: { put: async () => assert.fail('Unexpected payload offload') },
    }),
  });
  const errors = [];
  const writer = createTraceWriter({
    redis: reader,
    consumer: randomUUID(),
    loadRows: createTraceRowLoader({
      getPayload: async () => assert.fail('Unexpected payload reference'),
      lookupRuns: async () => [],
    }),
    insert: createClickHouseInserter(connection),
    warn: (message) => errors.push(message),
  });
  const shutdown = new AbortController();
  let task;
  try {
    assert.equal(await redis.dbsize(), 0, 'Use a disposable empty Redis database');
    await writer.initialize();
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    task = writer.run(shutdown.signal);
    const start = performance.now();
    let peak = 0;
    for (let offset = 0; offset < total; offset += 1000) {
      assert.equal(errors.length, 0, errors[0]);
      await Promise.all(
        Array.from({ length: 10 }, async (_, i) => {
          const response = await fetch(origin + '/v1/traces', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
            body: makeBatch(offset + i * 100, 100, Date.now()),
            signal: AbortSignal.timeout(30000),
          });
          assert.equal(response.status, 200, 'OTLP rejected a batch: ' + response.status);
          assert.deepEqual(await response.json(), {});
        }),
      );
      const depth = await redis.xlen(traceStreamKey);
      peak = Math.max(peak, depth);
      assert.ok(depth < 1000, 'Writer backlog reached 1000 batches');
    }
    const accepted = performance.now();
    while (await redis.xlen(traceStreamKey)) {
      assert.equal(errors.length, 0, errors[0]);
      assert.ok(performance.now() - accepted < 120000, 'Writer did not drain');
      await sleep(50);
    }
    const end = performance.now();
    assert.equal(await redis.xlen('spans:dlq'), 0);
    assert.equal(errors.length, 0, errors[0]);
    return {
      spans: total,
      acceptedPerSec: Math.round((total * 1000) / (accepted - start)),
      persistedPerSec: Math.round((total * 1000) / (end - start)),
      drainMs: Math.round(end - accepted),
      peakStreamBatches: peak,
      elapsedMs: Math.round(end - start),
    };
  } finally {
    shutdown.abort();
    try {
      await Promise.all([task, app.close()]);
    } finally {
      reader.disconnect();
      redis.disconnect();
    }
  }
}
module.exports = { ingest, makeBatch };
