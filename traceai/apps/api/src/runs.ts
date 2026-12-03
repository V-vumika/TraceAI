import {
  cancelRemainingSteps,
  db,
  memberships,
  stepRuns,
  transitionRun,
  workflowRuns,
  workflows,
} from "@traceai/db";
import {
  compileGraph,
  GraphCompilationError,
  nextPendingStatus,
  type StepJob,
} from "@traceai/engine";
import { getNodeDefinition, type Graph } from "@traceai/nodes";
import { and, eq, inArray } from "drizzle-orm";

export type RunOptions = {
  maxDurationMs?: number | undefined;
  triggerType?: "manual-trigger" | "webhook-trigger";
};

export function selectRunTrigger(graph: Graph, triggerType?: RunOptions["triggerType"]) {
  const triggers = graph.nodes.filter(
    ({ data }) =>
      typeof data.nodeType === "string" &&
      getNodeDefinition(data.nodeType)?.category === "Triggers",
  );
  const [trigger] = triggers;
  if (!trigger || triggers.length !== 1 || (triggerType && trigger.data.nodeType !== triggerType)) {
    const label = triggerType === "webhook-trigger" ? "webhook trigger" : "manual trigger";
    throw new GraphCompilationError([
      {
        code: "no-trigger",
        message: triggerType
          ? `The workflow must have one trigger, a ${label}.`
          : "The workflow must have exactly one trigger.",
        nodeIds: triggers.map(({ id }) => id),
        edgeIds: [],
      },
    ]);
  }
  return trigger;
}

export async function persistRun(
  workflowId: string,
  versionId: string,
  graph: Graph,
  input: unknown,
  { maxDurationMs, triggerType = "manual-trigger" }: RunOptions = {},
): Promise<{ runId: string; readySteps: StepJob[] }> {
  const compiled = compileGraph(graph);
  const trigger = selectRunTrigger(graph, triggerType);

  return db.transaction(async (tx) => {
    const now = new Date();
    const triggerOnly = compiled.topologicalOrder.length === 1;
    const [run] = await tx
      .insert(workflowRuns)
      .values({
        workflowId,
        workflowVersionId: versionId,
        status: triggerOnly ? "succeeded" : "queued",
        input,
        maxDurationMs,
        startedAt: triggerOnly ? now : undefined,
        finishedAt: triggerOnly ? now : undefined,
      })
      .returning({ id: workflowRuns.id });
    if (!run) throw new Error("Failed to create workflow run.");

    const readySteps: StepJob[] = [];
    const completedSteps = new Map([[trigger.id, { status: "succeeded", branch: null }]]);
    await tx.insert(stepRuns).values(
      compiled.topologicalOrder.map((nodeId) => {
        const step = { runId: run.id, nodeId, iteration: 0 };
        if (nodeId === trigger.id) {
          return {
            ...step,
            status: "succeeded",
            input,
            output: input,
            startedAt: now,
            finishedAt: now,
          };
        }
        const status = nextPendingStatus(compiled, nodeId, completedSteps);
        if (status === "queued") readySteps.push({ ...step, attempt: 1 });
        return { ...step, status, queuedAt: status === "queued" ? now : undefined };
      }),
    );

    return { runId: run.id, readySteps };
  });
}

export async function cancelRun(runId: string, userId: string) {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ status: workflowRuns.status })
      .from(workflowRuns)
      .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
      .innerJoin(memberships, eq(memberships.workspaceId, workflows.workspaceId))
      .where(
        and(
          eq(workflowRuns.id, runId),
          eq(memberships.userId, userId),
          inArray(memberships.role, ["owner", "member"]),
        ),
      )
      .for("update", { of: workflowRuns });
    if (!run) return;
    const { status } = run;
    if (status !== "queued" && status !== "running" && status !== "waiting") return run;

    await transitionRun(tx, runId, status, "cancelled");
    await cancelRemainingSteps(tx, runId);
    return { status: "cancelled" };
  });
}
