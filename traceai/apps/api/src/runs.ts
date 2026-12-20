import { isDeepStrictEqual } from "node:util";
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
  type RunStepSeed,
  type RunTransaction,
} from "@traceai/db";
import { compileGraph, GraphCompilationError, planInitialSteps, type RunTriggerType } from "@traceai/engine";
import {
  commonSettingsSchema, getNodeDefinition, httpConfig, llmConfig, nextCronFire,
  scheduleConfig, type Graph, type GraphNode,
} from "@traceai/nodes";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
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

const savedGraph = z.looseObject({ nodes: z.array(z.unknown()) });
const savedNode = z.looseObject({
  id: z.string(),
  data: z.looseObject({ nodeType: z.string(), config: z.unknown().optional(), settings: z.unknown().optional() }),
});
const draftConfig = z.record(z.string(), z.unknown());
const replayOverrides = sql<unknown>`${workflowRuns.replay}->'configOverrides'`;
const failureSettings = commonSettingsSchema.pick({ continueOnError: true });
const llmDetails = llmConfig.omit({ prompt: true, credentialId: true });
const httpDetails = httpConfig.pick({ method: true, url: true });

function savedRunNodes(definition: unknown) {
  const graph = savedGraph.safeParse(definition);
  return (graph.data?.nodes ?? []).flatMap((node) => {
    const parsed = savedNode.safeParse(node);
    return parsed.success ? [parsed.data] : [];
  });
}

function httpHost(address: string): string | undefined {
  try {
    const url = new URL(address);
    if (url.protocol === "http:" || url.protocol === "https:") return url.host;
  } catch {
    // Unresolved templates and invalid addresses have no displayable host.
  }
  return undefined;
}

function stepConfiguration(definition: unknown, nodeId: string) {
  const node = savedRunNodes(definition).find(({ id }) => id === nodeId);
  if (!node) return;
  const { nodeType, config, settings } = node.data;
  const parsedSettings = commonSettingsSchema.safeParse(settings ?? {});
  const result = {
    nodeType,
    ...(parsedSettings.success && { settings: parsedSettings.data }),
  };
  if (nodeType === "http") {
    const request = httpDetails.safeParse(config);
    if (!request.success) return result;
    const host = httpHost(request.data.url);
    return { ...result, config: { method: request.data.method, ...(host && { host }) } };
  }
  const schema = nodeType === "llm" ? llmDetails : getNodeDefinition(nodeType)?.configSchema;
  const parsedConfig = schema?.safeParse(config ?? {});
  return { ...result, ...(parsedConfig?.success && { config: parsedConfig.data }) };
}

function failedStepId(
  steps: { id: string; nodeId: string; status: string; finishedAt: Date | null }[],
  definition: unknown,
  runFinishedAt: Date | null,
) {
  const tolerated = new Set(savedRunNodes(definition)
    .filter(({ data }) => failureSettings.safeParse(data.settings ?? {}).data?.continueOnError)
    .map(({ id }) => id));
  const failures = steps.filter(({ status }) => status === "failed")
    .sort((a, b) => (b.finishedAt?.getTime() ?? 0) - (a.finishedAt?.getTime() ?? 0));
  const fatal = failures.filter(({ nodeId }) => !tolerated.has(nodeId));
  const cutoff = runFinishedAt?.getTime() ?? Infinity;
  const cause = fatal.find(({ finishedAt }) => (finishedAt?.getTime() ?? Infinity) <= cutoff);
  return (cause ?? fatal[0] ?? failures[0])?.id;
}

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
      inputCaptured: stepRuns.inputCaptured,
      output: stepRuns.output,
      hasRecordedOutput: isNotNull(stepRuns.output),
      logs: stepRuns.logs,
      error: stepRuns.error,
      definition: workflowVersions.definition,
    })
    .from(stepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, stepRuns.runId))
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .leftJoin(
      workflowVersions,
      and(
        eq(workflowVersions.id, workflowRuns.workflowVersionId),
        eq(workflowVersions.workflowId, workflowRuns.workflowId),
      ),
    )
    .where(and(eq(stepRuns.id, stepId), eq(stepRuns.runId, runId), runWorkspaceScope({ userId })));
  if (!step) return;
  const { definition, ...details } = step;
  const configuration = stepConfiguration(definition, details.nodeId);
  return { ...details, ...(configuration && { configuration }) };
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

async function readReplaySource(tx: RunTransaction, workflowId: string, sourceStepId: unknown) {
  const sourceId = z.uuid().safeParse(sourceStepId);
  if (!sourceId.success) return;
  const [source] = await tx
    .select({ runId: stepRuns.runId, stepId: stepRuns.id, nodeId: stepRuns.nodeId })
    .from(stepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, stepRuns.runId))
    .where(and(eq(stepRuns.id, sourceId.data), eq(workflowRuns.workflowId, workflowId)));
  return source;
}

export async function readRun(runId: string, access: RunAccess) {
  return db.transaction(
    async (tx) => {
      const [row] = await tx
        .select({
          id: workflowRuns.id,
          workflowId: workflowRuns.workflowId,
          workspaceId: workflows.workspaceId,
          versionId: workflowRuns.workflowVersionId,
          traceId: workflowRuns.traceId,
          status: workflowRuns.status,
          output: workflowRuns.output,
          hasRecordedOutput: isNotNull(workflowRuns.output),
          createdAt: workflowRuns.createdAt,
          startedAt: workflowRuns.startedAt,
          finishedAt: workflowRuns.finishedAt,
          definition: workflowVersions.definition,
          versionNumber: workflowVersions.version,
          isReplay: isNotNull(workflowRuns.replay),
          isEval: isNotNull(workflowRuns.evalRunId),
          sourceStepId: sql<string | null>`${workflowRuns.replay}->>'sourceStepId'`,
          hasOverrides: sql<boolean>`coalesce(jsonb_typeof(${replayOverrides}) = 'object' and ${replayOverrides} <> '{}'::jsonb, false)`,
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
      const { definition, versionNumber, isReplay, isEval, sourceStepId, hasOverrides, ...run } = row;
      const mode = isEval ? "eval" : isReplay ? "replay" : definition !== null && versionNumber === null ? "test" : "production";
      const graph = runGraphSchema.safeParse(definition);

      const steps = await tx
        .select({
          id: stepRuns.id,
          nodeId: stepRuns.nodeId,
          iteration: stepRuns.iteration,
          attempt: stepRuns.attempt,
          spanId: stepRuns.spanId,
          status: stepRuns.status,
          finishedAt: stepRuns.finishedAt,
          output: stepRuns.output,
          error: stepRuns.error,
        })
        .from(stepRuns)
        .where(eq(stepRuns.runId, run.id))
        .orderBy(stepRuns.iteration, stepRuns.nodeId);
      const failedId = run.status === "failed" ? failedStepId(steps, definition, run.finishedAt) : undefined;
      const replaySource = await readReplaySource(tx, run.workflowId, sourceStepId);
      return {
        run: { ...run, mode },
        steps,
        ...(replaySource && {
          replaySource: { ...replaySource, canApplyToDraft: run.status === "succeeded" && hasOverrides },
        }),
        ...(failedId && { failedStepId: failedId }),
        ...(graph.success && { graph: graph.data }),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function applyReplayToDraft(runId: string, userId: string) {
  return db.transaction(async (tx) => {
    // Lock the draft while merging, so concurrent draft writes cannot land between the read and update.
    const [run] = await tx
      .select({
        workflowId: workflows.id,
        draftGraph: workflows.draftGraph,
        updatedAt: workflows.updatedAt,
        status: workflowRuns.status,
        replay: workflowRuns.replay,
        definition: workflowVersions.definition,
      })
      .from(workflowRuns)
      .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
      .leftJoin(workflowVersions, and(
        eq(workflowVersions.id, workflowRuns.workflowVersionId),
        eq(workflowVersions.workflowId, workflows.id),
      ))
      .where(and(eq(workflowRuns.id, runId), runWorkspaceScope({ userId })))
      .for("no key update", { of: workflows });
    if (!run) return { status: "missing" } as const;
    const overrides = draftConfig.safeParse(run.replay?.configOverrides);
    if (run.status !== "succeeded" || !overrides.success || !Object.keys(overrides.data).length) {
      return { status: "unavailable" } as const;
    }

    const source = await readReplaySource(tx, run.workflowId, run.replay?.sourceStepId);
    const pinnedNode = savedRunNodes(run.definition).find(({ id }) => id === source?.nodeId);
    if (!pinnedNode) return { status: "unavailable" } as const;

    const draft = savedGraph.safeParse(run.draftGraph);
    const targets = draft.data?.nodes.flatMap((entry, index) => {
      const node = savedNode.safeParse(entry);
      return node.success && node.data.id === pinnedNode.id ? [{ node: node.data, index }] : [];
    });
    const target = targets?.[0];
    if (!draft.success || !target || targets?.length !== 1 || target.node.data.nodeType !== pinnedNode.data.nodeType) {
      return { status: "conflict" } as const;
    }
    const current = draftConfig.safeParse(target.node.data.config ?? {});
    if (!current.success) return { status: "conflict" } as const;

    const config = { ...current.data, ...overrides.data };
    let updatedAt = run.updatedAt;
    if (!isDeepStrictEqual(config, current.data)) {
      const nodes = [...draft.data.nodes];
      nodes[target.index] = { ...target.node, data: { ...target.node.data, config } };
      updatedAt = new Date();
      await tx.update(workflows)
        .set({ draftGraph: { ...draft.data, nodes }, updatedAt })
        .where(eq(workflows.id, run.workflowId));
    }
    return { status: "applied", workflowId: run.workflowId, nodeId: pinnedNode.id, updatedAt } as const;
  });
}

export async function readRerunSource(runId: string, userId: string, versionId?: string) {
  const [source] = await db
    .select({
      workflowId: workflowRuns.workflowId,
      versionId: workflowVersions.id,
      definition: workflowVersions.definition,
      input: workflowRuns.input,
      maxDurationMs: workflowRuns.maxDurationMs,
      isEval: isNotNull(workflowRuns.evalRunId),
    })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .leftJoin(
      workflowVersions,
      and(
        eq(workflowVersions.workflowId, workflowRuns.workflowId),
        versionId === undefined
          ? eq(workflowVersions.id, workflowRuns.workflowVersionId)
          : and(eq(workflowVersions.id, versionId), isNotNull(workflowVersions.version)),
      ),
    )
    .where(and(eq(workflowRuns.id, runId), runWorkspaceScope({ userId })));
  return source;
}

type ReplayFromSource = { runId: string; nodeId: string; stepId?: string | undefined };

async function planReplayFrom(
  tx: RunTransaction,
  definition: Graph,
  start: RunStepSeed,
  context: { workflowId: string; runId: string; iteration: number },
): Promise<RunStepSeed[] | undefined> {
  const graph = compileGraph(definition);
  const rerun = new Set([start.nodeId]);
  for (const nodeId of graph.topologicalOrder) {
    if (rerun.has(nodeId)) {
      for (const child of graph.children.get(nodeId) ?? []) rerun.add(child);
    }
  }
  // A downstream join can also depend on an independent branch. Copy the
  // inputs from every required branch outside the region that will execute.
  const required = new Set(rerun);
  for (const nodeId of [...graph.topologicalOrder].reverse()) {
    if (required.has(nodeId)) {
      for (const parent of graph.parents.get(nodeId) ?? []) required.add(parent);
    }
  }

  const saved = await tx.select({
    nodeId: stepRuns.nodeId,
    status: stepRuns.status,
    input: stepRuns.input,
    inputCaptured: stepRuns.inputCaptured,
    output: stepRuns.output,
    branch: stepRuns.branch,
    error: stepRuns.error,
    startedAt: stepRuns.startedAt,
    finishedAt: stepRuns.finishedAt,
  })
    .from(stepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, stepRuns.runId))
    .where(and(
      eq(stepRuns.runId, context.runId),
      eq(stepRuns.iteration, context.iteration),
      eq(workflowRuns.workflowId, context.workflowId),
      inArray(stepRuns.nodeId, [...required].filter((nodeId) => !rerun.has(nodeId))),
    ));
  const originals = new Map(saved.map((step) => [step.nodeId, step]));
  const steps: RunStepSeed[] = [];
  for (const nodeId of graph.topologicalOrder) {
    if (nodeId === start.nodeId) steps.push(start);
    else if (rerun.has(nodeId)) steps.push({ nodeId, status: "pending" });
    else if (required.has(nodeId)) {
      const original = originals.get(nodeId);
      if (!original) return;
      const { nodeId: savedNodeId, status, ...snapshot } = original;
      if (status === "succeeded" || status === "skipped" || (status === "failed" && graph.continueOnError.has(nodeId))) {
        steps.push({ nodeId: savedNodeId, status, snapshot });
      } else {
        return;
      }
    }
  }
  return steps;
}

export async function persistStepReplay(
  target: string | ReplayFromSource,
  userId: string,
  { configOverrides, safeMode }: { configOverrides: Record<string, unknown>; safeMode: boolean },
  publish: PublishRunEvents,
) {
  const fromHere = typeof target !== "string";
  return withRunEvents(db, publish, async (tx) => {
    const [source] = await tx
      .select({
        stepId: stepRuns.id,
        runId: stepRuns.runId,
        nodeId: stepRuns.nodeId,
        status: stepRuns.status,
        iteration: stepRuns.iteration,
        input: stepRuns.input,
        inputCaptured: stepRuns.inputCaptured,
        trigger: workflowRuns.input,
        workflowId: workflowRuns.workflowId,
        versionId: workflowVersions.id,
        definition: workflowVersions.definition,
        maxDurationMs: workflowRuns.maxDurationMs,
        replay: workflowRuns.replay,
      })
      .from(stepRuns)
      .innerJoin(workflowRuns, eq(workflowRuns.id, stepRuns.runId))
      .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
      .leftJoin(
        workflowVersions,
        and(
          eq(workflowVersions.id, workflowRuns.workflowVersionId),
          eq(workflowVersions.workflowId, workflowRuns.workflowId),
        ),
      )
      .where(and(
        fromHere
          ? and(
            eq(stepRuns.runId, target.runId),
            eq(stepRuns.nodeId, target.nodeId),
            target.stepId ? eq(stepRuns.id, target.stepId) : undefined,
          )
          : eq(stepRuns.id, target),
        runWorkspaceScope({ userId }),
      ))
      .orderBy(desc(stepRuns.iteration))
      .limit(1);
    if (!source) return { status: "missing" } as const;
    if (
      !source.versionId ||
      (source.status !== "succeeded" && source.status !== "failed") ||
      !savedRunNodes(source.definition).some(({ id }) => id === source.nodeId)
    ) {
      return { status: "unavailable" } as const;
    }
    if (source.inputCaptured === false && source.input === null) {
      return { status: "snapshot-missing" } as const;
    }

    const earlierContext = source.replay?.fromNodeId ? undefined : source.replay;
    const contextRunId = earlierContext?.contextRunId ?? source.runId;
    const contextIteration = earlierContext?.contextIteration ?? source.iteration;
    const start = { nodeId: source.nodeId, status: "queued" as const, input: source.input };
    const steps = fromHere
      ? await planReplayFrom(tx, source.definition as Graph, start, {
        workflowId: source.workflowId, runId: contextRunId, iteration: contextIteration,
      })
      : [start];
    if (!steps) return { status: "upstream-unavailable" } as const;
    const inheritedOverrides = !source.replay?.fromNodeId || source.replay.fromNodeId === source.nodeId
      ? source.replay?.configOverrides
      : undefined;

    const run = await insertRun(tx, {
      workflowId: source.workflowId,
      versionId: source.versionId,
      input: source.trigger,
      maxDurationMs: source.maxDurationMs ?? undefined,
      replay: {
        sourceStepId: source.stepId,
        contextRunId,
        contextIteration,
        configOverrides: { ...inheritedOverrides, ...configOverrides },
        safeMode,
        ...(fromHere && { fromNodeId: source.nodeId }),
      },
      steps,
    });
    return { status: "queued", run } as const;
  });
}

export async function persistRun(
  workflowId: string,
  versionId: string,
  graph: Graph,
  input: unknown,
  { maxDurationMs, triggerType }: RunOptions = {},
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
