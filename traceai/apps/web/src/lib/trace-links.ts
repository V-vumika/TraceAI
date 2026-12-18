import { z } from 'zod';
import type { RunStep } from './run-stream';
import type { RunTraceSpan } from './runs-api';

const textMessage = z.tuple([
  z.object({
    role: z.enum(['user', 'assistant']),
    parts: z.tuple([z.object({ type: z.literal('text'), content: z.string() })]),
  }),
]);

export function formatSpanContent(value: string) {
  try {
    const json: unknown = JSON.parse(value);
    const text = textMessage.safeParse(json);
    return text.success ? text.data[0].parts[0].content : JSON.stringify(json, null, 2);
  } catch {
    return value;
  }
}

export function* spanAncestorIds(span: RunTraceSpan, spans: ReadonlyMap<string, RunTraceSpan>) {
  const visited = new Set([span.spanId]);
  let parentId = span.parentSpanId;
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    yield parentId;
    parentId = spans.get(parentId)?.parentSpanId ?? null;
  }
}

export function nodeForSpan(
  span: RunTraceSpan,
  spans: ReadonlyMap<string, RunTraceSpan>,
  stepNodes: ReadonlyMap<string, string>,
) {
  const direct = stepNodes.get(span.spanId) ?? span.nodeId;
  if (direct) return direct;
  for (const parentId of spanAncestorIds(span, spans)) {
    const nodeId = stepNodes.get(parentId) ?? spans.get(parentId)?.nodeId;
    if (nodeId) return nodeId;
  }
  return null;
}

export function spanForStep(
  step: RunStep,
  steps: RunStep[],
  spans: ReadonlyMap<string, RunTraceSpan>,
) {
  if (step.spanId) {
    const span = spans.get(step.spanId);
    if (span?.kind === 'step' && (!span.nodeId || span.nodeId === step.nodeId)) return span;
    return undefined;
  }

  // Older snapshots may lack a saved span ID. Only use an unambiguous node and attempt.
  const sameAttempt = ({ nodeId, attempt }: RunStep) => nodeId === step.nodeId && attempt === step.attempt;
  if (steps.some((other) => other.id !== step.id && sameAttempt(other))) return undefined;
  let match: RunTraceSpan | undefined;
  for (const span of spans.values()) {
    if (span.kind !== 'step' || span.nodeId !== step.nodeId || span.attempt !== step.attempt) continue;
    if (match) return undefined;
    match = span;
  }
  return match;
}

export function llmSpanForStep(stepSpan: RunTraceSpan, spans: ReadonlyMap<string, RunTraceSpan>) {
  let match: RunTraceSpan | undefined;
  for (const span of spans.values()) {
    if (span.kind !== 'llm' || span.parentSpanId !== stepSpan.spanId) continue;
    if (match) return;
    match = span;
  }
  return match;
}
