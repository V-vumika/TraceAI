import { AsyncLocalStorage } from 'node:async_hooks';
import {
  context,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Span,
  type SpanContext,
  type SpanOptions,
} from '@opentelemetry/api';
import { RandomIdGenerator, SamplingDecision, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace';

export { SpanKind, SpanStatusCode, type Span } from '@opentelemetry/api';

const rootIds = new AsyncLocalStorage<SpanContext>();
const randomIds = new RandomIdGenerator();

function workflowTraceFlags(traceId: string): TraceFlags {
  // The worker may execute before the root is recorded. Match the Node SDK's
  // root decision when constructing a parent for a parent-based sampler.
  const sampler = process.env.OTEL_TRACES_SAMPLER;
  if (sampler === 'parentbased_always_off') return TraceFlags.NONE;
  if (sampler === 'parentbased_traceidratio') {
    const argument = Number(process.env.OTEL_TRACES_SAMPLER_ARG?.trim() || '1');
    const ratio = argument >= 0 && argument <= 1 ? argument : 1;
    const { decision } = new TraceIdRatioBasedSampler(ratio).shouldSample(ROOT_CONTEXT, traceId);
    return decision === SamplingDecision.RECORD_AND_SAMPLED ? TraceFlags.SAMPLED : TraceFlags.NONE;
  }
  return TraceFlags.SAMPLED;
}

function workflowIdentity(runId: string): SpanContext {
  // The run UUID survives queues, retries and process restarts. Its last eight
  // bytes give all processes the same ID for the eventual root span.
  const traceId = runId.replaceAll('-', '').toLowerCase();
  return { traceId, spanId: traceId.slice(-16), traceFlags: workflowTraceFlags(traceId) };
}

export const workflowIdGenerator = {
  generateSpanId: () => rootIds.getStore()?.spanId ?? randomIds.generateSpanId(),
  generateTraceId: () => rootIds.getStore()?.traceId ?? randomIds.generateTraceId(),
};

export function recordFinishedWorkflowRun(run: {
  id: string;
  workflowId: string;
  workflowVersionId: string | null;
  status: string;
  createdAt: Date;
  finishedAt: Date;
}) {
  try {
    const tracer = trace.getTracer('traceai');
    const span = rootIds.run(workflowIdentity(run.id), () => tracer.startSpan('workflow.run', {
      startTime: Math.min(run.createdAt.getTime(), run.finishedAt.getTime()),
      attributes: {
        run_id: run.id,
        workflow_id: run.workflowId,
        version_id: run.workflowVersionId ?? undefined,
        status: run.status,
      },
    }, ROOT_CONTEXT));
    if (run.status === 'failed' || run.status === 'timed_out') {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: run.status === 'timed_out' ? 'Workflow timed out.' : 'Workflow failed.',
      });
    }
    span.end(run.finishedAt);
  } catch {
    console.warn('Could not record a workflow run span.');
  }
}

export function withSpan<T>(
  name: string,
  options: SpanOptions,
  run: (span: Span) => Promise<T>,
  parent = context.active(),
): Promise<T> {
  return trace.getTracer('traceai').startActiveSpan(name, options, parent, async (span) => {
    try {
      return await run(span);
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

export function withWorkflowStepSpan<T>(
  job: { runId: string; nodeId: string; iteration: number; attempt: number; resume?: boolean },
  run: (span: Span) => Promise<T>,
): Promise<T> {
  const parent = trace.setSpanContext(ROOT_CONTEXT, { ...workflowIdentity(job.runId), isRemote: true });
  return withSpan('workflow.step', {
    attributes: {
      run_id: job.runId,
      node_id: job.nodeId,
      iteration: job.iteration,
      attempt: job.attempt,
      resumed: Boolean(job.resume),
    },
  }, run, parent);
}
