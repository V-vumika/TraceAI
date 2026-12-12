import { context, propagation, trace } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { expect, it, vi } from 'vitest';
import {
  recordFinishedWorkflowRun,
  SpanKind,
  SpanStatusCode,
  withSpan,
  withWorkflowStepSpan,
  workflowIdGenerator,
} from './spans';

async function withInMemorySpans(run: (exporter: InMemorySpanExporter, processor: SimpleSpanProcessor) => Promise<void>) {
  vi.stubEnv('OTEL_SDK_DISABLED', 'false');
  const exporter = new InMemorySpanExporter();
  const processor = new SimpleSpanProcessor({ exporter });
  const sdk = new NodeSDK({
    autoDetectResources: false,
    idGenerator: workflowIdGenerator,
    spanProcessors: [processor],
    metricReaders: [],
    logRecordProcessors: [],
  });
  sdk.start();

  try {
    await run(exporter, processor);
  } finally {
    await sdk.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
    vi.unstubAllEnvs();
  }
}

it('links independent step attempts and provider calls to a finished run without recording raw errors', async () => {
  vi.stubEnv('OTEL_TRACES_SAMPLER', 'parentbased_always_on');
  await withInMemorySpans(async (exporter, processor) => {
    const runId = 'a8000010-3e2d-4bd4-9d47-86605179bfa1';
    const step = { runId, nodeId: 'node', attempt: 1, iteration: 0 };
    const createdAt = new Date(Date.now() - 5000);
    await withWorkflowStepSpan(step, async () => {
      await withSpan('gen_ai.chat', { kind: SpanKind.CLIENT }, async () => undefined);
    });
    await expect(withWorkflowStepSpan({ ...step, attempt: 2 }, async () => {
      await withSpan('http.client', { kind: SpanKind.CLIENT }, async () => {
        throw new Error('fixture-secret');
      });
    })).rejects.toThrow('fixture-secret');
    const finishedAt = new Date();
    recordFinishedWorkflowRun({
      id: runId, workflowId: 'workflow', workflowVersionId: 'version', status: 'failed', createdAt, finishedAt,
    });
    await processor.forceFlush();

    const spans = exporter.getFinishedSpans();
    expect(spans.map(({ name }) => name)).toEqual(['gen_ai.chat', 'workflow.step', 'http.client', 'workflow.step', 'workflow.run']);
    const [genAi, first, http, second, root] = spans.map((span) => span.spanContext());
    expect(root?.traceId).toBe(runId.replaceAll('-', ''));
    expect(genAi?.traceId).toBe(root?.traceId);
    expect(http?.traceId).toBe(root?.traceId);
    expect(spans[0]?.parentSpanContext?.spanId).toBe(first?.spanId);
    expect(spans[2]?.parentSpanContext?.spanId).toBe(second?.spanId);
    expect(first?.spanId).not.toBe(second?.spanId);
    expect(spans[1]?.parentSpanContext?.spanId).toBe(root?.spanId);
    expect(spans[3]?.parentSpanContext?.spanId).toBe(root?.spanId);
    expect(spans[4]?.parentSpanContext).toBeUndefined();
    expect(spans[4]?.duration).toEqual([
      Math.floor((finishedAt.getTime() - createdAt.getTime()) / 1000),
      ((finishedAt.getTime() - createdAt.getTime()) % 1000) * 1_000_000,
    ]);
    expect(spans[2]).toMatchObject({ status: { code: SpanStatusCode.ERROR }, events: [] });
    expect(spans[2]?.status.message).toBeUndefined();
    expect(spans[4]?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'Workflow failed.' });
    expect(spans[4]?.attributes).toMatchObject({ run_id: runId, workflow_id: 'workflow', status: 'failed' });
  });
});

it.each([
  ['parentbased_always_off', '1', 0],
  ['parentbased_traceidratio', '0', 0],
  ['parentbased_traceidratio', '1', 3],
])('keeps parent-based sampling consistent for %s with ratio %s', async (sampler, ratio, spanCount) => {
  vi.stubEnv('OTEL_TRACES_SAMPLER', sampler);
  vi.stubEnv('OTEL_TRACES_SAMPLER_ARG', ratio);
  await withInMemorySpans(async (exporter, processor) => {
    const runId = 'a8000010-3e2d-4bd4-9d47-86605179bfa1';
    const step = { runId, nodeId: 'node', attempt: 1, iteration: 0 };
    const time = new Date();
    await expect(withWorkflowStepSpan(step, () =>
      withSpan('gen_ai.chat', { kind: SpanKind.CLIENT }, async () => 'completed'),
    )).resolves.toBe('completed');
    recordFinishedWorkflowRun({
      id: runId, workflowId: 'workflow', workflowVersionId: null, status: 'succeeded', createdAt: time, finishedAt: time,
    });
    await processor.forceFlush();
    expect(exporter.getFinishedSpans()).toHaveLength(spanCount);
  });
});
