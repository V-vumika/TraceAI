import { expect, it } from 'vitest';
import { makeBatch } from './otlp.cjs';

it('rejects partial traces and offsets that would split a parent from its children', () => {
  expect(() => makeBatch(1, 100, Date.now())).toThrow();
  expect(() => makeBatch(0, 99, Date.now())).toThrow();
});

it('generates distinct ten-span traces across request boundaries', () => {
  const ids = new Set();
  const traces = new Set();
  for (const offset of [0, 100]) {
    const payload = makeBatch(offset, 100, 1800000000000);
    expect(Buffer.byteLength(payload)).toBeLessThan(32768);
    const spans = JSON.parse(payload).resourceSpans[0].scopeSpans[0].spans;
    expect(spans).toHaveLength(100);
    for (const [index, span] of spans.entries()) {
      expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)).toBe(25000000n);
      const root = spans[index - (index % 10)];
      expect(span.traceId).toBe(root.traceId);
      expect(span.parentSpanId).toBe(index % 10 === 0 ? undefined : root.spanId);
      ids.add(span.spanId);
      traces.add(span.traceId);
    }
  }
  expect(ids.size).toBe(200);
  expect(traces.size).toBe(20);
});
