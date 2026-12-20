import {
  db,
  ownsStepLease,
  stepRuns,
  workflowRuns,
  workflows,
  workflowVersions,
} from '@traceai/db';
import type { CredentialKeyring } from '@traceai/crypto';
import {
  configTemplate,
  ExpressionResolutionError,
  isSelectedEdge,
  resolveTemplate,
  stepIdempotencyKey,
  type CompiledGraph,
  type ExpressionContext,
  type StepJob,
} from '@traceai/engine';
import { commonSettingsSchema, getNodeDefinition, type Graph } from '@traceai/nodes';
import { and, eq } from 'drizzle-orm';
import type { StepCompletion } from './advance';
import type { ClaimedStep } from './claim';
import { executeNode } from './executors';
import { workspaceCredentials } from './credentials';

type FinishedStep = Pick<ClaimedStep, 'nodeId' | 'output' | 'branch' | 'status' | 'finishedAt'>;

export async function executeClaimedStep(
  step: ClaimedStep,
  job: StepJob,
  graph: CompiledGraph | undefined,
  signal: AbortSignal,
  apiKey?: string,
  credentialKeyring?: CredentialKeyring,
): Promise<StepCompletion | undefined> {
  if (!step.leaseId || signal.aborted) return;
  if (!graph) return invalidStep(job.nodeId, 'The run has no pinned workflow version.');
  if (job.resume) return { status: 'success', output: step.input, logs: [], durationMs: 0, nodeType: 'delay' };
  const [run] = await db
    .select({
      workflowId: workflowRuns.workflowId,
      workspaceId: workflows.workspaceId,
      trigger: workflowRuns.input,
      replay: workflowRuns.replay,
      evalRunId: workflowRuns.evalRunId,
      evalNodeId: workflowRuns.evalNodeId,
      definition: workflowVersions.definition,
    })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .innerJoin(
      workflowVersions,
      and(
        eq(workflowVersions.id, workflowRuns.workflowVersionId),
        eq(workflowVersions.workflowId, workflows.id),
      ),
    )
    .where(eq(workflowRuns.id, job.runId));
  const node = (run?.definition as Graph | undefined)?.nodes.find(({ id }) => id === job.nodeId);
  const nodeType = node?.data.nodeType;
  if (!run || !node || typeof nodeType !== 'string')
    return invalidStep(job.nodeId, 'The node is missing from the pinned workflow version.');
  const settings = commonSettingsSchema.safeParse(node.data.settings ?? {});
  if (!settings.success) return invalidStep(job.nodeId, 'The node settings are invalid.');
  const { replay } = run;
  const replayingSavedInput = replay && (!replay.fromNodeId || replay.fromNodeId === job.nodeId);
  if (replayingSavedInput && getNodeDefinition(nodeType)?.category === 'Triggers') {
    return { status: 'success', output: step.input, logs: [], durationMs: 0, nodeType };
  }
  const sourceContext = replay?.fromNodeId ? undefined : replay;

  const steps = await db
    .select({
      nodeId: stepRuns.nodeId,
      output: stepRuns.output,
      branch: stepRuns.branch,
      status: stepRuns.status,
      finishedAt: stepRuns.finishedAt,
    })
    .from(stepRuns)
    .where(
      and(
        eq(stepRuns.runId, sourceContext?.contextRunId ?? job.runId),
        eq(stepRuns.iteration, sourceContext?.contextIteration ?? job.iteration),
      ),
    );
  const available = new Map(
    steps
      .filter(
        ({ nodeId, status }) =>
          status === 'succeeded' || (status === 'failed' && graph.continueOnError.has(nodeId)),
      )
      .map((source) => [source.nodeId, source]),
  );
  const parents = new Map<string, FinishedStep>();
  for (const { source, sourceHandle } of graph.dependencies.get(job.nodeId) ?? []) {
    const parent = available.get(source);
    if (parent && isSelectedEdge(sourceHandle, parent)) parents.set(source, parent);
  }
  const input = replayingSavedInput
    ? step.input
    : run.evalNodeId ? run.trigger
      : selectInput([...parents.values()], nodeType, graph.mergeAny.has(job.nodeId), run.trigger);
  const nodes = Object.fromEntries([...available].map(([id, { output }]) => [id, { output }]));

  const [saved] = await db
    .update(stepRuns)
    .set({ input: replayingSavedInput ? undefined : input, inputCaptured: true })
    .where(
      and(
        eq(stepRuns.id, step.id),
        eq(stepRuns.status, 'running'),
        eq(stepRuns.attempt, job.attempt),
        ownsStepLease(step.leaseId),
      ),
    )
    .returning({ id: stepRuns.id });
  if (!saved) return;

  let config: Record<string, unknown>;
  try {
    config = resolveConfig(
      node.data.config,
      nodeType,
      { input, trigger: run.trigger, nodes },
      job.nodeId,
      replayingSavedInput ? replay.configOverrides : undefined,
    );
  } catch (error) {
    if (!(error instanceof ExpressionResolutionError)) throw error;
    return {
      status: 'error',
      nodeType,
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        nodeId: error.nodeId,
        path: error.path,
      },
      logs: [],
      durationMs: 0,
    };
  }

  const result = await executeNode(
    {
      runId: job.runId,
      workflowId: run.workflowId,
      workspaceId: run.workspaceId,
      nodeId: job.nodeId,
      nodeType,
      attempt: job.attempt,
      iteration: job.iteration,
      idempotencyKey: stepIdempotencyKey(job),
      config,
      useCredential: workspaceCredentials(run.workspaceId, credentialKeyring),
      settings: settings.data,
      input,
      trigger: run.trigger,
      safeMode: Boolean(run.evalRunId) || replay?.safeMode === true,
      signal,
      log: () => undefined,
    },
    apiKey,
  );
  return result.status === 'error' ? { ...result, nodeType, maxRetries: settings.data.maxRetries } : { ...result, nodeType };
}

function selectInput(
  parents: FinishedStep[],
  nodeType: string,
  waitForAny: boolean,
  trigger: unknown,
): unknown {
  if (waitForAny) {
    parents.sort(
      (left, right) =>
        (left.finishedAt?.getTime() ?? Infinity) - (right.finishedAt?.getTime() ?? Infinity),
    );
    return parents[0] ? parents[0].output : trigger;
  }
  if (nodeType === 'merge' || parents.length > 1) {
    return Object.fromEntries(parents.map(({ nodeId, output }) => [nodeId, output]));
  }
  return parents[0] ? parents[0].output : trigger;
}

function resolveConfig(
  value: unknown,
  nodeType: string,
  context: ExpressionContext,
  nodeId: string,
  overrides?: Record<string, unknown>,
) {
  const config = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return Object.fromEntries(
    Object.entries({ ...config, ...overrides }).map(([path, field]: [string, unknown]) => {
      const template = configTemplate(nodeType, path, field);
      if (template === undefined) return [path, field];
      const resolved = resolveTemplate(template, context, { nodeId, path });
      return [
        path,
        nodeType === 'http' &&
        (path === 'headers' || path === 'body') &&
        typeof resolved !== 'string'
          ? JSON.stringify(resolved)
          : resolved,
      ];
    }),
  );
}

function invalidStep(nodeId: string, message: string): StepCompletion {
  return {
    status: 'error',
    error: { code: 'invalid-config', message, retryable: false, nodeId },
    logs: [],
    durationMs: 0,
  };
}
