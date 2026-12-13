import {
  cancelRemainingSteps,
  db,
  insertRun,
  memberships,
  scheduleTriggers,
  stepRuns,
  transitionRun,
  workflowRuns,
  workflowVersions,
  workflows,
  withRunEvents,
  type PublishRunEvents,
  type RunTransaction,
} from "@traceai/db";
import { GraphCompilationError, planInitialSteps, type RunTriggerType } from "@traceai/engine";
import { nextCronFire, scheduleConfig, type Graph, type GraphNode } from "@traceai/nodes";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

export type RunOptions = {
  maxDurationMs?: number | undefined;
  triggerType?: RunTriggerType;
};

export type RunAccess = { userId: string } | { workspaceId: string };

// Expose the canvas layout without copying executable node configuration.
const runGraphSchema = z.object({
  nodes: z.array(
    z.object({
      id: z.string(),
      position: z.object({ x: z.number(), y: z.number() }),
      data: z.object({ nodeType: z.string(), label: z.string().optional() }),
    }),
  ),
  edges: z.array(
    z.object({
      id: z.string(),
      source: z.string(),
      target: z.string(),
      sourceHandle: z.string().nullable().optional(),
    }),
  ),
});

function runWorkspaceScope(access: RunAccess) {
  if ("workspaceId" in access) return eq(workflows.workspaceId, access.workspaceId);
  return inArray(
    workflows.workspaceId,
    db
      .select({ workspaceId: memberships.workspaceId })
      .from(memberships)
      .where(
        and(
          eq(memberships.userId, access.userId),
          inArray(memberships.role, ["owner", "member"]),
        ),
      ),
  );
}

export async function canReadRun(runId: string, access: RunAccess): Promise<boolean> {
  const [run] = await db
    .select({ id: workflowRuns.id })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(and(eq(workflowRuns.id, runId), runWorkspaceScope(access)))
    .limit(1);
  return Boolean(run);
}

export async function readRunStep(runId: string, stepId: string, userId: string) {
  const [step] = await db
    .select({
      id: stepRuns.id,
      nodeId: stepRuns.nodeId,
      iteration: stepRuns.iteration,
      attempt: stepRuns.attempt,
      spanId: stepRuns.spanId,
      status: stepRuns.status,
      input: stepRuns.input,
      output: stepRuns.output,
      logs: stepRuns.logs,
      error: stepRuns.error,
    })
    .from(stepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, stepRuns.runId))
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(and(eq(stepRuns.id, stepId), eq(stepRuns.runId, runId), runWorkspaceScope({ userId })));
  return step;
}

export async function readRunTraceScope(runId: string, userId: string) {
  const [run] = await db
    .select({
      runId: workflowRuns.id,
      traceId: workflowRuns.traceId,
      workspaceId: workflows.workspaceId,
      workflowId: workflows.id,
    })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(and(eq(workflowRuns.id, runId), runWorkspaceScope({ userId })))
    .limit(1);
  return run;
}

export async function readRun(runId: string, access: RunAccess) {
  return db.transaction(
    async (tx) => {
      const [row] = await tx
        .select({
          id: workflowRuns.id,
          workflowId: workflowRuns.workflowId,
          versionId: workflowRuns.workflowVersionId,
          traceId: workflowRuns.traceId,
          status: workflowRuns.status,
          output: workflowRuns.output,
          createdAt: workflowRuns.createdAt,
          startedAt: workflowRuns.startedAt,
          finishedAt: workflowRuns.finishedAt,
          definition: workflowVersions.definition,
          versionNumber: workflowVersions.version,
        })
        .from(workflowRuns)
        .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
        .leftJoin(
          workflowVersions,
          and(
            eq(workflowVersions.id, workflowRuns.workflowVersionId),
            eq(workflowVersions.workflowId, workflowRuns.workflowId),
          ),
        )
        .where(and(eq(workflowRuns.id, runId), runWorkspaceScope(access)));
      if (!row) return;
      const { definition, versionNumber, ...run } = row;
      const mode = definition !== null && versionNumber === null ? "test" : "production";
      const graph = runGraphSchema.safeParse(definition);

      const steps = await tx
        .select({
          id: stepRuns.id,
          nodeId: stepRuns.nodeId,
          iteration: stepRuns.iteration,
          attempt: stepRuns.attempt,
          spanId: stepRuns.spanId,
          status: stepRuns.status,
          output: stepRuns.output,
          error: stepRuns.error,
        })
        .from(stepRuns)
        .where(eq(stepRuns.runId, run.id))
        .orderBy(stepRuns.iteration, stepRuns.nodeId);
      return { run: { ...run, mode }, steps, ...(graph.success && { graph: graph.data }) };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function persistRun(
  workflowId: string,
  versionId: string,
  graph: Graph,
  input: unknown,
  { maxDurationMs, triggerType = "manual-trigger" }: RunOptions = {},
  publish?: PublishRunEvents,
) {
  const steps = planInitialSteps(graph, triggerType);
  return withRunEvents(db, publish, (tx) =>
    insertRun(tx, { workflowId, versionId, input, maxDurationMs, steps }),
  );
}

export async function persistTestRun(
  workflowId: string,
  graph: Graph,
  input: unknown,
  publish: PublishRunEvents,
) {
  const steps = planInitialSteps(graph);
  return withRunEvents(db, publish, async (tx) => {
    const [snapshot] = await tx
      .insert(workflowVersions)
      .values({ workflowId, definition: graph })
      .returning({ id: workflowVersions.id });
    if (!snapshot) throw new Error("Failed to save the test run snapshot.");
    return insertRun(tx, { workflowId, versionId: snapshot.id, input, steps });
  });
}

export async function updatePublishedSchedule(
  tx: RunTransaction,
  workflowId: string,
  workflowVersionId: string,
  trigger: GraphNode,
) {
  const config =
    trigger.data.nodeType === "schedule-trigger"
      ? scheduleConfig.safeParse(trigger.data.config ?? {})
      : undefined;
  if (config && !config.success) {
    throw new GraphCompilationError([
      {
        code: "invalid-config",
        message: "The Schedule Trigger has invalid settings.",
        nodeIds: [trigger.id],
        edgeIds: [],
      },
    ]);
  }
  const schedule = config?.data;
  if (!schedule?.enabled) {
    await tx.delete(scheduleTriggers).where(eq(scheduleTriggers.workflowId, workflowId));
    return schedule ? null : undefined;
  }

  const { cron, timezone } = schedule;
  const nextFireAt = nextCronFire(cron, timezone, new Date());
  const [active] = await tx
    .insert(scheduleTriggers)
    .values({ workflowId, workflowVersionId, cron, timezone, nextFireAt })
    .onConflictDoUpdate({
      target: scheduleTriggers.workflowId,
      set: {
        workflowVersionId,
        cron,
        timezone,
        nextFireAt: sql`case
          when ${scheduleTriggers.cron} = excluded.cron and ${scheduleTriggers.timezone} = excluded.timezone
          then ${scheduleTriggers.nextFireAt} else excluded.next_fire_at end`,
      },
    })
    .returning({ nextFireAt: scheduleTriggers.nextFireAt });
  if (!active) throw new Error("Failed to activate workflow schedule.");
  return active.nextFireAt;
}

export async function cancelRun(runId: string, userId: string, publish?: PublishRunEvents) {
  return withRunEvents(db, publish, async (tx) => {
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
