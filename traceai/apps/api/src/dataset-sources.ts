import { stepRuns, workflowRuns, workflows, workflowVersions, type RunTransaction } from '@traceai/db';
import { isSelectedEdge } from '@traceai/engine';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';

const finishedRunStatuses = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
const graphEdges = z.array(z.object({
  source: z.string(),
  target: z.string(),
  sourceHandle: z.string().nullable().optional(),
}));

type DatasetSource = {
  sourceRunId: string;
  sourceStepId?: string;
  input: unknown;
  output: unknown;
  hasOutput: boolean;
};

type ReadSources =
  | { status: 'ready'; sources: DatasetSource[] }
  | { status: 'missing' | 'unavailable' };

type CompletedStep = Pick<typeof stepRuns.$inferSelect, 'nodeId' | 'status' | 'branch' | 'output'> & {
  hasOutput: boolean;
};

function finalOutput(edges: unknown, completed: CompletedStep[]) {
  const graph = graphEdges.safeParse(edges);
  if (!graph.success) return completed.find((step) => step.hasOutput)?.output;

  const latest = new Map<string, CompletedStep>();
  // The query orders the latest result first for each node.
  for (const step of completed) {
    if (!latest.has(step.nodeId)) latest.set(step.nodeId, step);
  }
  const upstream = new Set<string>();
  for (const edge of graph.data) {
    const source = latest.get(edge.source);
    if (source && latest.has(edge.target) && isSelectedEdge(edge.sourceHandle ?? null, source)) {
      upstream.add(edge.source);
    }
  }
  const results = Array.from(latest.values()).filter((step) => step.hasOutput && !upstream.has(step.nodeId));
  if (results.length <= 1) return results[0]?.output;
  return Object.fromEntries(results.map(({ nodeId, output }) => [nodeId, output]));
}

async function readRuns(tx: RunTransaction, workspaceId: string, ids: string[]): Promise<ReadSources> {
  const runs = await tx.select({
    id: workflowRuns.id,
    status: workflowRuns.status,
    input: workflowRuns.input,
    output: workflowRuns.output,
    hasOutput: isNotNull(workflowRuns.output),
    edges: sql<unknown>`${workflowVersions.definition}->'edges'`,
  }).from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .leftJoin(workflowVersions, and(
      eq(workflowVersions.id, workflowRuns.workflowVersionId),
      eq(workflowVersions.workflowId, workflowRuns.workflowId),
    ))
    .where(and(inArray(workflowRuns.id, ids), eq(workflows.workspaceId, workspaceId)));
  if (runs.length !== ids.length) return { status: 'missing' };
  if (runs.some(({ status }) => !finishedRunStatuses.has(status))) return { status: 'unavailable' };

  const fallbackIds = runs.filter((run) => !run.hasOutput && run.status === 'succeeded').map(({ id }) => id);
  const byRun = new Map<string, CompletedStep[]>();
  if (fallbackIds.length > 0) {
    const steps = await tx.select({
      runId: stepRuns.runId,
      nodeId: stepRuns.nodeId,
      status: stepRuns.status,
      branch: stepRuns.branch,
      output: stepRuns.output,
      hasOutput: sql<boolean>`${stepRuns.status} = 'succeeded' or ${stepRuns.output} is not null`,
    }).from(stepRuns).where(and(
      inArray(stepRuns.runId, fallbackIds),
      inArray(stepRuns.status, ['succeeded', 'failed']),
    )).orderBy(desc(stepRuns.iteration), sql`${stepRuns.finishedAt} desc nulls last`, desc(stepRuns.id));
    for (const step of steps) {
      const group = byRun.get(step.runId);
      if (group) group.push(step);
      else byRun.set(step.runId, [step]);
    }
  }

  const sources = new Map(runs.map((run) => {
    const output = run.hasOutput ? run.output : finalOutput(run.edges, byRun.get(run.id) ?? []);
    return [run.id, { sourceRunId: run.id, input: run.input, output, hasOutput: output !== undefined }];
  }));
  return { status: 'ready', sources: ids.map((id) => sources.get(id)!) };
}

async function readSteps(tx: RunTransaction, workspaceId: string, ids: string[]): Promise<ReadSources> {
  const steps = await tx.select({
    id: stepRuns.id,
    sourceRunId: stepRuns.runId,
    status: stepRuns.status,
    input: stepRuns.input,
    inputCaptured: stepRuns.inputCaptured,
    output: stepRuns.output,
    hasOutput: sql<boolean>`${stepRuns.status} = 'succeeded' or ${stepRuns.output} is not null`,
  }).from(stepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, stepRuns.runId))
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(and(inArray(stepRuns.id, ids), eq(workflows.workspaceId, workspaceId)));
  if (steps.length !== ids.length) return { status: 'missing' };
  if (steps.some(({ status, input, inputCaptured }) =>
    (status !== 'succeeded' && status !== 'failed') || (inputCaptured === false && input === null)
  )) return { status: 'unavailable' };

  const sources = new Map(steps.map(({ id, sourceRunId, input, output, hasOutput }) =>
    [id, { sourceRunId, sourceStepId: id, input, output, hasOutput }],
  ));
  return { status: 'ready', sources: ids.map((id) => sources.get(id)!) };
}

export function readDatasetSources(
  tx: RunTransaction,
  workspaceId: string,
  selection: { runIds: string[] } | { stepIds: string[] },
) {
  return 'runIds' in selection
    ? readRuns(tx, workspaceId, [...new Set(selection.runIds)])
    : readSteps(tx, workspaceId, [...new Set(selection.stepIds)]);
}
