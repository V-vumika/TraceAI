import type { readTraceRuns } from '@traceai/db';
import { z } from 'zod';
import { jsonType, parseTraceBatch, type TraceAttribute, type TraceBatch } from './otlp';

type TraceRun = Awaited<ReturnType<typeof readTraceRuns>>[number];
type Resource = NonNullable<TraceBatch['resourceSpans']>[number];
type Scope = NonNullable<Resource['scopeSpans']>[number];
type Span = NonNullable<Scope['spans']>[number];
type Value = TraceAttribute['value'];

const workspaceIdSchema = z.uuid();

function hexId(id: string | Uint8Array) {
  return typeof id === 'string' ? id.toLowerCase() : Buffer.from(id).toString('hex');
}

function runUuid(traceId: string | Uint8Array) {
  return hexId(traceId).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function timestamp(nanos: bigint) {
  const date = new Date(Number(nanos / 1_000_000n)).toISOString();
  return date.slice(0, 19).replace('T', ' ') + '.' + String(nanos / 1_000n % 1_000_000n).padStart(6, '0');
}

function stringifyValue(value: Value): string {
  if (typeof value?.stringValue === 'string') return value.stringValue;
  if (value?.intValue != null) return String(value.intValue);
  if (value?.doubleValue != null) return String(value.doubleValue);
  if (value?.boolValue != null) return String(value.boolValue);
  if (value?.bytesValue != null) return String(value.bytesValue);
  if (value?.arrayValue) return JSON.stringify(value.arrayValue.values ?? []);
  if (value?.kvlistValue) return JSON.stringify(value.kvlistValue.values ?? []);
  return '';
}

function tokenCount(value: Value) {
  if (value?.intValue == null || BigInt(value.intValue) < 0n) return null;
  return String(value.intValue);
}

function spanContent(attributes: Map<string, Value>) {
  const text = (key: string) => stringifyValue(attributes.get(key));
  return {
    input: text('gen_ai.input.messages') || text('input') || null,
    output: text('gen_ai.output.messages') || text('output') || null,
  };
}

export function readTraceBatchSpanContent(payload: Buffer, traceId: string, spanId: string) {
  const batch = parseTraceBatch(jsonType, payload);
  for (const resource of batch?.resourceSpans ?? []) {
    for (const scope of resource.scopeSpans ?? []) {
      const span = scope.spans?.find((span) => hexId(span.traceId) === traceId && hexId(span.spanId) === spanId);
      if (span) return spanContent(new Map((span.attributes ?? []).map(({ key, value }) => [key, value])));
    }
  }
  return undefined;
}

function spanType(name: string, provider: string) {
  switch (name) {
    case 'workflow.run': return 'run';
    case 'workflow.step': return 'step';
    case 'http.client': return 'http';
    default: return provider ? 'llm' : 'custom';
  }
}

function toRow(
  span: Span,
  workspaceId: string,
  run: TraceRun | undefined,
  payload: { bucket: string; key: string } | undefined,
  resource: Resource,
  scope: Scope,
) {
  const attributes = new Map((span.attributes ?? []).map(({ key, value }) => [key, value]));
  const content = payload ? undefined : spanContent(attributes);
  const text = (key: string) => stringifyValue(attributes.get(key));
  const provider = text('gen_ai.provider.name');
  const start = BigInt(span.startTimeUnixNano);
  const end = BigInt(span.endTimeUnixNano);
  const attempt = Number(attributes.get('attempt')?.intValue ?? 0);
  const cost = attributes.get('traceai.cost.usd')?.doubleValue;
  const storedAttributes = Object.fromEntries(
    [...attributes].map(([key, value]) => [key, stringifyValue(value)] as const)
      .filter(([key, value]) => !payload || (
        Buffer.byteLength(value) <= 8192 &&
        !['input', 'output', 'gen_ai.input.messages', 'gen_ai.output.messages'].includes(key)
      )),
  );
  if (!payload) {
    if (span.events?.length) storedAttributes['otel.events'] = JSON.stringify(span.events);
    if (span.links?.length) storedAttributes['otel.links'] = JSON.stringify(span.links);
    if (resource.resource) storedAttributes['otel.resource'] = JSON.stringify(resource.resource);
    if (scope.scope) storedAttributes['otel.scope'] = JSON.stringify(scope.scope);
  }
  return {
    workspace_id: workspaceId,
    trace_id: hexId(span.traceId),
    span_id: hexId(span.spanId),
    parent_span_id: span.parentSpanId ? hexId(span.parentSpanId) || null : null,
    run_id: run?.runId ?? null,
    workflow_id: run?.workflowId ?? null,
    version_id: run?.versionId ?? null,
    node_id: text('node_id'),
    node_type: text('node_type'),
    span_kind: spanType(span.name, provider),
    name: span.name,
    status: span.status?.code === 2 ? 'error' : 'ok',
    start_time: timestamp(start),
    end_time: timestamp(end),
    duration_ms: Number(end - start) / 1_000_000,
    attempt: Number.isInteger(attempt) && attempt >= 0 && attempt <= 65_535 ? attempt : 0,
    gen_ai_system: provider,
    gen_ai_model: text('gen_ai.response.model') || text('gen_ai.request.model'),
    input_tokens: tokenCount(attributes.get('gen_ai.usage.input_tokens')),
    output_tokens: tokenCount(attributes.get('gen_ai.usage.output_tokens')),
    cost_usd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null,
    input: content?.input ?? '',
    output: content?.output ?? '',
    payload_bucket: payload?.bucket ?? '',
    payload_ref: payload?.key ?? '',
    error_type: text('error.type'),
    error_message: span.status?.message ?? text('error.message'),
    attributes: storedAttributes,
    mode: run?.isEval ? 'eval' : run?.isReplay ? 'replay' : run ? (run.versionId && run.version === null ? 'test' : 'production') : '',
  };
}

export function createTraceRowLoader({
  getPayload,
  lookupRuns,
}: {
  getPayload(bucket: string, key: string): Promise<Buffer>;
  lookupRuns(runIds: string[]): Promise<TraceRun[]>;
}) {
  return async (fields: string[]): Promise<string[]> => {
    const entry = new Map<string, string>();
    for (let i = 0; i < fields.length; i += 2) {
      const key = fields[i];
      const value = fields[i + 1];
      if (key === undefined || value === undefined) throw new Error('Invalid stream entry.');
      entry.set(key, value);
    }
    const source = entry.get('source');
    if (source !== 'internal' && source !== 'workspace') throw new Error('Missing trace source.');
    const workspaceId = source === 'workspace' ? workspaceIdSchema.parse(entry.get('workspace_id')) : undefined;
    const bucket = entry.get('payload_bucket');
    const key = entry.get('payload_ref');
    const inline = entry.get('payload');
    let payload: { bucket: string; key: string } | undefined;
    let buffer: Buffer;
    if (inline !== undefined && bucket === undefined && key === undefined) {
      buffer = Buffer.from(inline);
    } else if (inline === undefined && bucket && key) {
      payload = { bucket, key };
      buffer = await getPayload(bucket, key);
    } else {
      throw new Error('Invalid trace payload reference.');
    }
    const batch = parseTraceBatch(jsonType, buffer);
    const spans = batch?.resourceSpans?.flatMap((resource) =>
      resource.scopeSpans?.flatMap((scope) =>
        scope.spans?.map((span) => ({ resource, scope, span })) ?? [],
      ) ?? [],
    );
    if (!spans?.length) throw new Error('Invalid trace payload.');

    // Workflow trace IDs come from PostgreSQL run UUIDs. External keys only set workspace scope.
    const runIds = [...new Set(spans.map(({ span }) => runUuid(span.traceId)))];
    const runs = new Map(
      source === 'internal' ? (await lookupRuns(runIds)).map((run) => [run.runId, run] as const) : [],
    );
    return spans.map(({ span, scope, resource }) => {
      const run = runs.get(runUuid(span.traceId));
      const rowWorkspaceId = workspaceId ?? run?.workspaceId;
      if (!rowWorkspaceId) throw new Error('Trace run missing from PostgreSQL.');
      return JSON.stringify(toRow(span, rowWorkspaceId, run, payload, resource, scope));
    });
  };
}
