import { describe, expect, it } from 'vitest';
import type { RunStep } from './run-stream';
import type { RunTraceSpan } from './runs-api';
import { formatSpanContent, llmSpanForStep, nodeForSpan, spanAncestorIds, spanForStep } from './trace-links';

const sample: RunTraceSpan = {
  spanId: 'selected-step',
  parentSpanId: 'root',
  nodeId: 'classify',
  nodeType: 'llm',
  kind: 'step',
  name: 'workflow.step',
  status: 'ok',
  startTime: '2026-12-13T00:00:00.000000Z',
  endTime: '2026-12-13T00:00:00.001000Z',
  durationMs: 1,
  attempt: 2,
};

const step: RunStep = {
  id: 'saved-step',
  nodeId: 'classify',
  iteration: 2,
  status: 'succeeded',
  attempt: 2,
  spanId: sample.spanId,
};

function index(...spans: RunTraceSpan[]) {
  return new Map(spans.map((span) => [span.spanId, span]));
}

describe('Canvas and trace links', () => {
  it('uses the model call under the exact attempt and leaves ambiguous prompts unavailable', () => {
    const call = { ...sample, kind: 'llm' as const, spanId: 'chat', parentSpanId: sample.spanId };
    const previous = { ...call, spanId: 'earlier-chat', parentSpanId: 'earlier-step' };
    const duplicate = { ...call, spanId: 'another-chat' };
    expect(llmSpanForStep(sample, index(previous, call))).toBe(call);
    expect(llmSpanForStep(sample, index(previous))).toBeUndefined();
    expect(llmSpanForStep(sample, index(call, duplicate))).toBeUndefined();
    expect(formatSpanContent('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(formatSpanContent('[{"role":"user","parts":[{"type":"text","content":"Recorded prompt"}]}]'))
      .toBe('Recorded prompt');
  });

  it('links the saved span even when another iteration has a span for the same node and attempt', () => {
    const earlier = { ...sample, spanId: 'earlier-step' };
    const steps = [{ ...step, id: 'older', iteration: 1, spanId: earlier.spanId }, step];
    expect(spanForStep(step, steps, index(earlier, sample))).toBe(sample);
    expect(spanForStep(step, steps, index(earlier))).toBeUndefined();
  });

  it('falls back only for an unambiguous legacy node and attempt', () => {
    const legacy = { ...step, spanId: null };
    const oldAttempt = { ...sample, spanId: 'old-attempt', attempt: 1 };
    const otherIteration = { ...sample, spanId: 'other-iteration' };
    expect(spanForStep(legacy, [legacy], index(oldAttempt, sample))).toBe(sample);
    expect(spanForStep(legacy, [legacy], index(oldAttempt))).toBeUndefined();
    expect(spanForStep(legacy, [legacy], index(sample, otherIteration))).toBeUndefined();
    expect(spanForStep(legacy, [legacy, { ...legacy, id: 'earlier', iteration: 1 }], index(sample)))
      .toBeUndefined();
  });

  it('links calls through a parent step, even when only the run snapshot supplies its node ID', () => {
    const parent = { ...sample, nodeId: null };
    const child = { ...sample, spanId: 'chat', kind: 'llm' as const, nodeId: null, parentSpanId: parent.spanId };
    const nested = { ...child, spanId: 'nested-call', parentSpanId: child.spanId };
    const root = { ...sample, spanId: 'root', nodeId: null, parentSpanId: null, kind: 'run' as const };
    const spans = index(parent, child, nested, root);
    expect(nodeForSpan(nested, spans, new Map([[parent.spanId, step.nodeId]]))).toBe(step.nodeId);
    expect([...spanAncestorIds(nested, spans)]).toEqual([child.spanId, parent.spanId, root.spanId]);
    expect(nodeForSpan(root, spans, new Map())).toBeNull();
  });

  it('uses the saved parent ID when the trace is partial and terminates cyclic parent chains', () => {
    const a = { ...sample, spanId: 'a', nodeId: null, parentSpanId: 'b' };
    const b = { ...sample, spanId: 'b', nodeId: null, parentSpanId: 'a' };
    expect(nodeForSpan(a, index(a), new Map())).toBeNull();
    expect(nodeForSpan(a, index(a), new Map([[b.spanId, 'classify']]))).toBe('classify');
    expect(nodeForSpan(a, index(a, b), new Map())).toBeNull();
    expect([...spanAncestorIds(a, index(a, b))]).toEqual([b.spanId]);
  });
});
