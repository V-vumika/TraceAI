import { setTimeout as delay } from 'node:timers/promises';
import type { createTraceWriterMetrics } from '@traceai/telemetry/metrics';
import type { Redis } from 'ioredis';
import { traceStreamKey } from './trace-buffer';

const group = 'writers';
const failuresKey = 'spans:failures';
const deadLetterKey = 'spans:dlq';
const failureLimit = 5;
const pageSize = 16;
const maxInsertBytes = 8 * 1024 * 1024;

type Entry = [id: string, fields: string[]];
type Prepared = { id: string; rows: string[] };
type FailureStage = 'load' | 'insert';

// Only the consumer that still owns an entry may settle it. Deleting settled entries
// also releases capacity in the producer's bounded stream.
const acknowledge = `
  for i = 3, #ARGV do
    local id = ARGV[i]
    local pending = redis.call('XPENDING', KEYS[1], ARGV[1], id, id, 1)
    if pending[1] and pending[1][2] == ARGV[2] then
      redis.call('XACK', KEYS[1], ARGV[1], id)
      redis.call('XDEL', KEYS[1], id)
      redis.call('HDEL', KEYS[2], id)
    end
  end
`;

const recordFailure = `
  local group, consumer, id, stage = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
  local pending = redis.call('XPENDING', KEYS[1], group, id, id, 1)
  if not pending[1] or pending[1][2] ~= consumer then return 0 end
  local failures = redis.call('HINCRBY', KEYS[2], id, 1)
  if failures < tonumber(ARGV[5]) then return failures end

  local original = redis.call('XRANGE', KEYS[1], id, id)
  if original[1] then
    local fields = {'stream_id', id, 'failures', tostring(failures), 'stage', stage}
    for _, value in ipairs(original[1][2]) do table.insert(fields, value) end
    redis.call('XADD', KEYS[3], '*', unpack(fields))
  end
  redis.call('XACK', KEYS[1], group, id)
  redis.call('XDEL', KEYS[1], id)
  redis.call('HDEL', KEYS[2], id)
  return failures
`;

export function createTraceWriter({
  redis,
  consumer,
  loadRows,
  insert,
  warn,
  idleMs = 60_000,
  batchRows = 10_000,
  flushMs = 1_000,
  metrics,
}: {
  redis: Pick<Redis, 'xgroup' | 'xreadgroup' | 'xautoclaim' | 'hdel' | 'eval'>;
  consumer: string;
  loadRows(fields: string[]): Promise<string[]>;
  insert(body: string): Promise<void>;
  warn(message: string): void;
  idleMs?: number;
  batchRows?: number;
  flushMs?: number;
  metrics?: Pick<ReturnType<typeof createTraceWriterMetrics>, 'insertDuration' | 'deadLetters'>;
}) {
  let claimCursor = '0-0';

  async function initialize() {
    try {
      await redis.xgroup('CREATE', traceStreamKey, group, '0', 'MKSTREAM');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('BUSYGROUP')) throw error;
    }
  }

  async function reclaim() {
    const [cursor, entries, deleted] = await redis.xautoclaim(
      traceStreamKey, group, consumer, idleMs, claimCursor, 'COUNT', pageSize,
    ) as [string, Entry[], string[]?];
    claimCursor = cursor;
    if (deleted?.length) await redis.hdel(failuresKey, ...deleted);
    return entries;
  }

  async function read(blockMs: number) {
    const result = await redis.xreadgroup(
      'GROUP', group, consumer, 'COUNT', pageSize, 'BLOCK', blockMs, 'STREAMS', traceStreamKey, '>',
    ) as [string, Entry[]][] | null;
    return result?.[0]?.[1] ?? [];
  }

  async function fail(id: string, stage: FailureStage) {
    const count = await redis.eval(
      recordFailure, 3, traceStreamKey, failuresKey, deadLetterKey, group, consumer, id, stage, failureLimit,
    );
    if (typeof count === 'number' && count >= failureLimit) {
      metrics?.deadLetters.inc({ stage });
      warn(`Trace entry ${id} moved to the dead-letter stream after ${count} failures (${stage}).`);
    } else if (count) {
      warn(`Trace entry ${id} will be retried after failure ${count} (${stage}).`);
    }
  }

  async function insertChunk(rows: string[]) {
    const startedAt = performance.now();
    let status = 'error';
    try {
      await insert(rows.join('\n'));
      status = 'success';
    } finally {
      metrics?.insertDuration.observe({ status }, (performance.now() - startedAt) / 1000);
    }
  }

  async function persist(entries: Prepared[]) {
    const rows = entries.flatMap((entry) => entry.rows);
    try {
      // One oversized Redis entry can take multiple inserts. Settle it only after all succeed.
      const chunk: string[] = [];
      let bytes = 0;
      for (const row of rows) {
        const rowBytes = Buffer.byteLength(row) + 1;
        if (chunk.length && (chunk.length === batchRows || bytes + rowBytes > maxInsertBytes)) {
          await insertChunk(chunk);
          chunk.length = 0;
          bytes = 0;
        }
        chunk.push(row);
        bytes += rowBytes;
      }
      if (chunk.length) await insertChunk(chunk);
    } catch {
      for (const entry of entries) await fail(entry.id, 'insert');
      return;
    }
    await redis.eval(acknowledge, 2, traceStreamKey, failuresKey, group, consumer, ...entries.map(({ id }) => id));
  }

  async function processWindow(signal?: AbortSignal) {
    let entries = await reclaim();
    if (!entries.length && !signal?.aborted) entries = await read(flushMs);
    if (!entries.length) return;

    const deadline = performance.now() + flushMs;
    let pending: Prepared[] = [];
    let rowCount = 0;
    let bytes = 0;
    async function flush() {
      if (!pending.length) return;
      await persist(pending);
      pending = [];
      rowCount = 0;
      bytes = 0;
    }

    while (entries.length) {
      const loading = Promise.allSettled(entries.map(([, fields]) => loadRows(fields)));
      if (pending.length) {
        // A slow object fetch should not delay rows that are already ready.
        const timer = new AbortController();
        try {
          const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
          const loaded = await Promise.race([loading, delay(remaining, undefined, { signal: timer.signal })]);
          if (!loaded) await flush();
        } finally {
          timer.abort();
        }
      }
      const prepared = await loading;
      for (const [index, [id]] of entries.entries()) {
        const result = prepared[index];
        if (result?.status !== 'fulfilled' || !result.value.length) {
          await fail(id, 'load');
          continue;
        }
        const rows = result.value;
        const entryBytes = rows.reduce((size, row) => size + Buffer.byteLength(row) + 1, 0);
        if (rowCount + rows.length > batchRows || bytes + entryBytes > maxInsertBytes) await flush();
        pending.push({ id, rows });
        rowCount += rows.length;
        bytes += entryBytes;
        if (rowCount >= batchRows || bytes >= maxInsertBytes || performance.now() >= deadline) await flush();
      }
      const remaining = Math.ceil(deadline - performance.now());
      entries = remaining > 0 && !signal?.aborted ? await read(remaining) : [];
    }
    await flush();
  }

  async function run(signal: AbortSignal) {
    let ready = false;
    while (!signal.aborted) {
      try {
        if (!ready) {
          await initialize();
          ready = true;
        }
        await processWindow(signal);
      } catch {
        ready = false;
        warn('Trace writer Redis operation failed. Pending entries are recoverable.');
        await delay(1_000, undefined, { signal }).catch(() => {});
      }
    }
  }

  return { initialize, processWindow, run };
}
