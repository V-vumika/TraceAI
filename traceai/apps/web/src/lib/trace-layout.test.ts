import { describe, expect, it } from 'vitest';
import type { RunTraceSpan } from './runs-api';
import { traceTimeline, traceTree } from './trace-layout';

function span(spanId: string, parentSpanId: string | null, start = 0, end = 100): RunTraceSpan {
  const timestamp = (micros: number) => `2026-12-13T01:00:00.${String(micros).padStart(6, '0')}Z`;
  return {
    spanId,
    parentSpanId,
    nodeId: null,
    nodeType: null,
    name: spanId,
    kind: 'step',
    status: 'ok',
    startTime: timestamp(start),
    endTime: timestamp(end),
    durationMs: (end - start) / 1_000,
    attempt: 1,
  };
}

describe('Trace layout', () => {
  it('preserves timing and overlap even when spans start in the same millisecond', () => {
    const run = span('run', null, 1, 401);
    const step = span('step', 'run', 101, 301);
    const concurrent = span('concurrent', 'run', 201, 301);
    expect(traceTimeline([run, step, concurrent])).toEqual({
      durationMs: 0.4,
      rows: [
        { span: run, offsetMs: 0, offsetPercent: 0, widthPercent: 100 },
        { span: step, offsetMs: 0.1, offsetPercent: 25, widthPercent: 50 },
        { span: concurrent, offsetMs: 0.2, offsetPercent: 50, widthPercent: 25 },
      ],
    });
  });

  it('lays out instantaneous and empty traces without a zero division', () => {
    const instant = span('instant', null, 7, 7);
    expect(traceTimeline([instant])).toEqual({
      durationMs: 0,
      rows: [{ span: instant, offsetMs: 0, offsetPercent: 0, widthPercent: 0 }],
    });
    expect(traceTimeline([])).toEqual({ durationMs: 0, rows: [] });
  });

  it('orders branches by their parent IDs and keeps spans with missing parents visible', () => {
    const child = span('early-child', 'run');
    const orphan = span('orphan', 'missing');
    const nested = span('nested', 'early-child');
    const run = span('run', null);
    const sibling = span('sibling', 'run');
    expect(traceTree([child, orphan, nested, run, sibling])).toEqual([
      { span: orphan, depth: 0, hasChildren: false },
      { span: run, depth: 0, hasChildren: true },
      { span: child, depth: 1, hasChildren: true },
      { span: nested, depth: 2, hasChildren: false },
      { span: sibling, depth: 1, hasChildren: false },
    ]);
  });

  it('shows each span only once when parent links form a cycle', () => {
    const first = span('first', 'second');
    const second = span('second', 'first');
    expect(traceTree([first, second])).toEqual([
      { span: first, depth: 0, hasChildren: true },
      { span: second, depth: 1, hasChildren: false },
    ]);
  });
});
