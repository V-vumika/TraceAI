import { createTraceWriterMetrics } from '@traceai/telemetry/metrics';
import { expect, it, vi } from 'vitest';
import { createTraceWriter } from './trace-writer';

it.each(['success', 'error'] as const)('measures ClickHouse insert %s and counts dead-letter moves', async (status) => {
  const metrics = createTraceWriterMetrics();
  const insert = vi.fn(async () => {
    if (status === 'error') throw new Error('ClickHouse unavailable');
  });
  const writer = createTraceWriter({
    redis: {
      xgroup: vi.fn(),
      xreadgroup: vi.fn().mockResolvedValue(null),
      xautoclaim: vi.fn().mockResolvedValue(['0-0', [['1-0', ['batch', 'value']]]]),
      hdel: vi.fn(),
      eval: vi.fn().mockResolvedValue(5),
    },
    consumer: 'test',
    loadRows: async () => ['{}'],
    insert,
    warn: vi.fn(),
    metrics,
  });
  await writer.processWindow();
  expect(insert).toHaveBeenCalledExactlyOnceWith('{}');
  const text = await metrics.registry.metrics();
  expect(text).toContain(`clickhouse_insert_duration_seconds_count{status="${status}"} 1`);
  if (status === 'error') expect(text).toContain('ingest_trace_batches_dead_lettered_total{stage="insert"} 1');
});
