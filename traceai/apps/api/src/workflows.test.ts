import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  apiKeys,
  db,
  insertRun,
  memberships,
  scheduleTriggers,
  stepRuns,
  users,
  webhookTriggers,
  workflowRuns,
  workflowVersions,
  withRunEvents,
} from "@traceai/db";
import * as telemetry from "@traceai/telemetry/spans";
import { workflowTemplates } from "@traceai/nodes";
import { app } from "./server";
import { persistRun } from "./runs";
import { StepDispatcher } from "@traceai/engine";

afterEach(() => { vi.restoreAllMocks(); });

const password = "TestPass123!";
const runId = Date.now();

type AuthHeaders = { authorization: string };

async function registerUser(label: string): Promise<AuthHeaders> {
  const email = `wf-${label}-${runId}@example.com`;

  const signup = await app.inject({
    method: "POST",
    url: "/auth/signup",
    payload: { name: `Workflow ${label}`, email, password },
  });
  expect(signup.statusCode).toBe(201);

  const login = await app.inject({
    method: "POST",
    url: "/auth/login",
    payload: { email, password },
  });
  expect(login.statusCode).toBe(200);

  return { authorization: `Bearer ${login.json().accessToken}` };
}

const triggerNode = {
  id: "a",
  type: "workflow",
  position: { x: 0, y: 0 },
  data: { nodeType: "manual-trigger", label: "Manual Trigger" },
};

const llmNode = {
  id: "b",
  type: "workflow",
  position: { x: 288, y: 0 },
  data: {
    nodeType: "llm",
    label: "LLM",
    config: {
      provider: "mock",
      model: "mock-1",
      prompt: "Hello {{ input }}",
      temperature: 0.7,
      maxTokens: 512,
    },
    settings: { timeoutSeconds: 60, maxRetries: 0, continueOnError: false },
  },
};

const fullGraph = {
  nodes: [triggerNode, llmNode],
  edges: [
    { id: "e1", source: "a", target: "b", sourceHandle: null, targetHandle: null },
  ],
};

const smallGraph = { nodes: [triggerNode], edges: [] };
const webhookNode = {
  ...triggerNode,
  data: { nodeType: "webhook-trigger", label: "Webhook Trigger" },
};
const webhookGraph = { ...fullGraph, nodes: [webhookNode, llmNode] };

let owner: AuthHeaders;
let stranger: AuthHeaders;
let workspaceId = "";
let workflowId = "";

async function readDraft() {
  const response = await app.inject({
    method: "GET",
    url: `/workflows/${workflowId}`,
    headers: owner,
  });
  expect(response.statusCode).toBe(200);
  return response.json().workflow.draftGraph;
}

describe("Workflow routes", () => {
  beforeAll(async () => {
    await app.ready();
    owner = await registerUser("owner");
    stranger = await registerUser("stranger");

    const workspace = await app.inject({
      method: "POST",
      url: "/workspaces",
      headers: owner,
      payload: { name: "Workflow tests" },
    });
    expect(workspace.statusCode).toBe(201);
    workspaceId = workspace.json().workspace.id;
  });

  afterAll(async () => {
    await app.close();
  });

  it("creates a workflow with an empty draft", async () => {
    const response = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/workflows`,
      headers: owner,
      payload: { name: "Autosave test" },
    });

    expect(response.statusCode).toBe(201);

    // Set the id first, so the next tests still work if a later check fails.
    workflowId = response.json().workflow.id;
    expect(workflowId).toBeTruthy();

    // Read it back from the database instead of trusting the create response.
    expect(await readDraft()).toEqual({ nodes: [], edges: [] });
  });

  it("copies a starter into a private draft and rejects unknown templates", async () => {
    const create = (headers: AuthHeaders, templateSlug: string) => app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/workflows`,
      headers,
      payload: { name: "Starter test", templateSlug },
    });
    expect((await create(stranger, "qa-bot")).statusCode).toBe(403);
    expect((await create(owner, "unknown")).statusCode).toBe(400);
    const saved = await create(owner, "qa-bot");
    expect(saved.statusCode).toBe(201);
    const { workflow } = saved.json();
    expect(workflow.workspaceId).toBe(workspaceId);
    expect(workflow.definition).toEqual({ nodes: [], edges: [] });
    const read = await app.inject({
      method: "GET",
      url: `/workflows/${workflow.id}`,
      headers: owner,
    });
    expect(read.statusCode).toBe(200);
    const template = workflowTemplates.find((item) => item.slug === "qa-bot");
    expect(template).toBeDefined();
    expect(read.json().workflow.draftGraph).toEqual(template?.graph);
  });

  it("lists the workspaces of the user", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/workspaces",
      headers: owner,
    });

    expect(response.statusCode).toBe(200);
    const found = response
      .json()
      .workspaces.find((item: { id: string }) => item.id === workspaceId);
    expect(found?.role).toBe("owner");
  });

  it("lists the workflows of a workspace", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/workflows`,
      headers: owner,
    });

    expect(response.statusCode).toBe(200);
    const ids = response
      .json()
      .workflows.map((item: { id: string }) => item.id);
    expect(ids).toContain(workflowId);
  });

  it("saves a draft and reads back the same graph", async () => {
    const save = await app.inject({
      method: "PATCH",
      url: `/workflows/${workflowId}/draft`,
      headers: owner,
      payload: { graph: fullGraph },
    });

    expect(save.statusCode).toBe(200);
    expect(save.json().id).toBe(workflowId);
    expect(await readDraft()).toEqual(fullGraph);
  });

  it("overwrites the draft on the next save", async () => {
    const save = await app.inject({
      method: "PATCH",
      url: `/workflows/${workflowId}/draft`,
      headers: owner,
      payload: { graph: smallGraph },
    });

    expect(save.statusCode).toBe(200);
    expect(await readDraft()).toEqual(smallGraph);
  });

  it("rejects an invalid graph and keeps the saved one", async () => {
    const save = await app.inject({
      method: "PATCH",
      url: `/workflows/${workflowId}/draft`,
      headers: owner,
      payload: { graph: { nodes: "oops", edges: [] } },
    });

    expect(save.statusCode).toBe(400);
    expect(await readDraft()).toEqual(smallGraph);
  });

  it("rejects a graph with too many nodes", async () => {
    const nodes = Array.from({ length: 501 }, (_, index) => ({
      id: `n${index}`,
      position: { x: 0, y: 0 },
      data: {},
    }));

    const save = await app.inject({
      method: "PATCH",
      url: `/workflows/${workflowId}/draft`,
      headers: owner,
      payload: { graph: { nodes, edges: [] } },
    });

    expect(save.statusCode).toBe(400);
  });

  it("hides a workflow from users outside the workspace", async () => {
    const read = await app.inject({
      method: "GET",
      url: `/workflows/${workflowId}`,
      headers: stranger,
    });
    expect(read.statusCode).toBe(404);

    const save = await app.inject({
      method: "PATCH",
      url: `/workflows/${workflowId}/draft`,
      headers: stranger,
      payload: { graph: fullGraph },
    });
    expect(save.statusCode).toBe(404);

    const list = await app.inject({
      method: "GET",
      url: `/workspaces/${workspaceId}/workflows`,
      headers: stranger,
    });
    expect(list.statusCode).toBe(403);

    const create = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/workflows`,
      headers: stranger,
      payload: { name: "Sneaky workflow" },
    });
    expect(create.statusCode).toBe(403);

    expect(await readDraft()).toEqual(smallGraph);
  });

  it("requires login", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/workflows/${workflowId}`,
    });

    expect(response.statusCode).toBe(401);
  });

  it("rejects an invalid workflow id", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/workflows/not-a-uuid",
      headers: owner,
    });

    expect(response.statusCode).toBe(400);
  });

  async function storeVersion(version: number, definition: unknown) {
    const [stored] = await db
      .insert(workflowVersions)
      .values({ workflowId, version, definition })
      .returning({ id: workflowVersions.id });
    if (!stored) throw new Error("Failed to insert test workflow version.");
    return stored.id;
  }

  async function startRun(versionId: string, input: unknown, headers = owner, maxDurationMs?: number) {
    return app.inject({
      method: "POST",
      url: "/api/v1/workflows/" + workflowId + "/runs",
      headers,
      payload: { versionId, input, maxDurationMs },
    });
  }

  it("accepts an optional run duration and rejects an invalid duration", async () => {
    const versionId = await storeVersion(90, fullGraph);
    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockResolvedValue(undefined);
    const response = await startRun(versionId, {}, owner, 2_147_483_647);
    expect(response.statusCode).toBe(202);
    const { runId } = response.json<{ runId: string }>();
    expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }))
      .toMatchObject({ status: "queued", maxDurationMs: 2_147_483_647 });
    const unlimited = await startRun(versionId, {});
    expect(unlimited.statusCode).toBe(202);
    const unlimitedId = unlimited.json<{ runId: string }>().runId;
    expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, unlimitedId) }))
      .toMatchObject({ status: "queued", maxDurationMs: null });
    for (const invalid of [0, -1, 1.5, 2_147_483_648]) {
      expect((await startRun(versionId, {}, owner, invalid)).statusCode).toBe(400);
    }
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it("creates a run and initializes every step from the requested version", async () => {
    const versionId = await storeVersion(1, {
      nodes: [
        ...fullGraph.nodes,
        { ...llmNode, id: "c" },
        { ...llmNode, id: "d" },
        { ...llmNode, id: "e" },
      ],
      edges: [
        ...fullGraph.edges,
        { id: "e2", source: "b", target: "c" },
        { id: "e3", source: "a", target: "d" },
        { id: "e4", source: "a", target: "e" },
        { id: "e5", source: "d", target: "e" },
      ],
    });
    const input = { ticket: "sample", urgent: false };
    let committedNodeIds: string[] = [];
    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockImplementationOnce(async (jobs) => {
      const [first] = jobs;
      if (!first) throw new Error("Expected ready steps.");
      // An independent PostgreSQL connection can only see committed rows.
      const rows = await db.select().from(stepRuns).where(eq(stepRuns.runId, first.runId));
      committedNodeIds = rows.map((row) => row.nodeId).sort();
    });
    const response = await startRun(versionId, input);

    expect(response.statusCode).toBe(202);
    const { runId: createdId } = response.json<{ runId: string }>();
    expect(committedNodeIds).toEqual(["a", "b", "c", "d", "e"]);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([
      { runId: createdId, nodeId: "b", iteration: 0, attempt: 1 },
      { runId: createdId, nodeId: "d", iteration: 0, attempt: 1 },
    ]);
    const run = await db.query.workflowRuns.findFirst({
      where: eq(workflowRuns.id, createdId),
    });
    expect(run).toMatchObject({
      workflowId,
      workflowVersionId: versionId,
      status: "queued",
      input,
    });

    const steps = await db
      .select()
      .from(stepRuns)
      .where(eq(stepRuns.runId, createdId))
      .orderBy(stepRuns.nodeId);
    expect(steps).toMatchObject([
      { nodeId: "a", status: "succeeded", iteration: 0, input, output: input, finishedAt: expect.any(Date) },
      { nodeId: "b", status: "queued", iteration: 0 },
      { nodeId: "c", status: "pending", iteration: 0 },
      { nodeId: "d", status: "queued", iteration: 0 },
      { nodeId: "e", status: "pending", iteration: 0 },
    ]);

    const runPath = `/api/v1/runs/${createdId}`;
    const read = await app.inject({ method: "GET", url: runPath, headers: owner });
    expect(read.statusCode).toBe(200);
    const { graph } = read.json();
    expect(graph.nodes.map((node: { id: string }) => node.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(graph.nodes[1]).toEqual({
      id: llmNode.id,
      position: llmNode.position,
      data: { label: llmNode.data.label, nodeType: llmNode.data.nodeType },
    });
    expect(graph.edges[0]).toEqual({ id: "e1", source: "a", target: "b", sourceHandle: null });
    expect((await app.inject({ method: "GET", url: runPath, headers: stranger })).statusCode).toBe(404);
  });

  it("rejects a run when the version is missing or the user lacks access", async () => {
    const versionId = await storeVersion(2, fullGraph);
    expect((await startRun(versionId, {}, stranger)).statusCode).toBe(404);
    expect((await startRun("00000000-0000-4000-8000-000000000000", {})).statusCode).toBe(404);

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/workflows/" + workflowId + "/runs",
      headers: owner,
      payload: { input: {} },
    });
    expect(response.statusCode).toBe(400);
  });

  it("returns stored node details only to members of the step’s run workspace", async () => {
    const [run] = await db.insert(workflowRuns).values({ workflowId, status: "failed" }).returning();
    if (!run) throw new Error("Expected an inspector run fixture.");
    const fields = {
      nodeId: "inspect",
      spanId: "0123456789abcdef",
      status: "failed",
      input: { document: 42 },
      output: null,
      logs: ["Read the document"],
      error: { code: "node-error", message: "Could not finish", retryable: false },
    };
    const [step] = await db.insert(stepRuns).values({ runId: run.id, ...fields }).returning();
    if (!step) throw new Error("Expected an inspector step fixture.");
    const url = `/api/v1/runs/${run.id}/steps/${step.id}`;
    const response = await app.inject({ method: "GET", url, headers: owner });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({ step: {
      id: step.id, iteration: 0, attempt: 1, inputCaptured: null, hasRecordedOutput: false, ...fields,
    } });
    expect((await app.inject({ method: "GET", url, headers: stranger })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: `/api/v1/runs/${randomUUID()}/steps/${step.id}`, headers: owner })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/v1/runs/${run.id}/steps/invalid`, headers: owner })).statusCode).toBe(400);
  });

  it("identifies the failed step and exposes only its workspace-scoped saved configuration", async () => {
    const httpNode = {
      ...llmNode,
      id: "request",
      data: {
        nodeType: "http", label: "Request",
        config: {
          method: "POST", url: "https://user:private-password@example.test/private-path?key=private-key",
          headers: '{"Authorization":"private-header"}', body: '{"secret":"private-body"}',
        },
        settings: { continueOnError: true },
      },
    };
    const otherNode = { ...llmNode, id: "other" };
    const versionId = await storeVersion(91, {
      ...fullGraph,
      nodes: [...fullGraph.nodes, httpNode, otherNode],
    });
    const finishedAt = new Date("2026-12-18T08:00:00.000Z");
    const [run] = await db.insert(workflowRuns).values({
      workflowId, workflowVersionId: versionId, status: "failed", finishedAt,
    }).returning();
    if (!run) throw new Error("Expected a failed run fixture.");
    const [tolerated, failed] = await db.insert(stepRuns).values([
      { runId: run.id, nodeId: httpNode.id, status: "failed", finishedAt },
      { runId: run.id, nodeId: llmNode.id, status: "failed", finishedAt, iteration: 1, attempt: 2 },
      { runId: run.id, nodeId: otherNode.id, status: "failed", finishedAt: new Date(finishedAt.getTime() + 1000) },
    ]).returning();
    if (!tolerated || !failed) throw new Error("Expected failed step fixtures.");

    const path = `/api/v1/runs/${run.id}`;
    const summary = await app.inject({ method: "GET", url: path, headers: owner });
    expect(summary.statusCode).toBe(200);
    expect(summary.json().failedStepId).toBe(failed.id);
    expect(summary.json().graph.nodes[1].data).toEqual({ label: "LLM", nodeType: "llm" });

    const read = (stepId: string, headers: AuthHeaders) =>
      app.inject({ method: "GET", url: `${path}/steps/${stepId}`, headers });
    const llm = await read(failed.id, owner);
    expect(llm.statusCode).toBe(200);
    expect(llm.json().step.configuration).toEqual({
      nodeType: "llm",
      config: { provider: "mock", model: "mock-1", temperature: 0.7, maxTokens: 512 },
      settings: llmNode.data.settings,
    });
    const http = await read(tolerated.id, owner);
    expect(http.statusCode).toBe(200);
    expect(http.json().step.configuration.config).toEqual({ method: "POST", host: "example.test" });
    expect(http.body).not.toContain("private-");
    expect((await read(failed.id, stranger)).statusCode).toBe(404);
  });

  it("queues an any-mode merge directly from the trigger while its other parent waits", async () => {
    const versionId = await storeVersion(6, {
      nodes: [
        ...fullGraph.nodes,
        { ...llmNode, id: "join", data: { nodeType: "merge", config: { mode: "any" } } },
      ],
      edges: [
        ...fullGraph.edges,
        { id: "trigger-join", source: "a", target: "join" },
        { id: "llm-join", source: "b", target: "join" },
      ],
    });
    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockResolvedValueOnce(undefined);
    const response = await startRun(versionId, {});
    expect(response.statusCode).toBe(202);
    const { runId } = response.json<{ runId: string }>();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([
      { runId, nodeId: "b", iteration: 0, attempt: 1 },
      { runId, nodeId: "join", iteration: 0, attempt: 1 },
    ]);
    expect((await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, runId) }))
      .find(({ nodeId }) => nodeId === "join")?.status).toBe("queued");
  });

  it("rejects invalid graphs before creating a run", async () => {
    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue");
    const versionId = await storeVersion(3, { nodes: [], edges: [] });
    const response = await startRun(versionId, {});

    expect(response.statusCode).toBe(422);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await db.query.workflowRuns.findFirst({
      where: eq(workflowRuns.workflowVersionId, versionId),
    })).toBeUndefined();
  });

  it("completes a trigger-only run without dispatching any step jobs", async () => {
    const versionId = await storeVersion(7, smallGraph);
    const record = vi.spyOn(telemetry, "recordFinishedWorkflowRun");
    await expect(withRunEvents(db, undefined, async (tx) => {
      await insertRun(tx, {
        workflowId, versionId, input: {}, steps: [{ nodeId: triggerNode.id, status: "succeeded" }],
      });
      throw new Error("Fixture rollback");
    })).rejects.toThrow("Fixture rollback");
    expect(record).not.toHaveBeenCalled();
    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockResolvedValueOnce(undefined);
    const response = await startRun(versionId, {});
    expect(response.statusCode).toBe(202);
    const { runId } = response.json<{ runId: string }>();
    const run = await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) });
    const traceId = runId.replaceAll("-", "");
    expect(run).toMatchObject({ status: "succeeded", finishedAt: expect.any(Date), traceId });
    const snapshot = await app.inject({ method: "GET", url: `/api/v1/runs/${runId}`, headers: owner });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json()).toMatchObject({ run: { id: runId, traceId }, steps: [{ spanId: null }] });
    expect(run?.startedAt).toEqual(run?.finishedAt);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([]);
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: runId, workflowId, workflowVersionId: versionId, status: "succeeded",
    }));
  });

  it("returns the committed run ID and preserves ready steps when Redis rejects delivery", async () => {
    const versionId = await storeVersion(5, fullGraph);
    vi.spyOn(StepDispatcher.prototype, "enqueue").mockRejectedValueOnce(new Error("Redis unavailable"));
    const response = await startRun(versionId, {});
    expect(response.statusCode).toBe(202);
    const { runId } = response.json<{ runId: string }>();
    const steps = await db.select().from(stepRuns).where(eq(stepRuns.runId, runId)).orderBy(stepRuns.nodeId);
    expect(steps.map(({ nodeId, status }) => [nodeId, status])).toEqual([["a", "succeeded"], ["b", "queued"]]);
  });

  function rerun(id: string, headers?: AuthHeaders, payload?: object) {
    return app.inject({ method: "POST", url: `/api/v1/runs/${id}/rerun`, headers, payload });
  }

  it("reruns the saved version and input with fresh steps and a distinct trace", async () => {
    const pinned = await storeVersion(92, webhookGraph);
    await storeVersion(93, smallGraph);
    const input = { body: { ticket: 42 }, sample: [false, null] };
    const [original] = await db.insert(workflowRuns).values({
      workflowId, workflowVersionId: pinned, input, status: "failed", maxDurationMs: 8000,
    }).returning();
    if (!original) throw new Error("Expected a source run.");
    await db.insert(stepRuns).values({
      runId: original.id, nodeId: llmNode.id, status: "failed", attempt: 3,
      input: { resolved: true }, error: { message: "Original failure" },
    });
    const originalSteps = await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, original.id) });

    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockImplementationOnce(async ([job]) => {
      const saved = job && await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, job.runId) });
      expect(saved).toMatchObject({ status: "queued", workflowVersionId: pinned, input });
    });
    const response = await rerun(original.id, owner);
    expect(response.statusCode).toBe(202);
    const { runId } = response.json<{ runId: string }>();
    expect(runId).not.toBe(original.id);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ runId, nodeId: llmNode.id, iteration: 0, attempt: 1 }]);
    await expect(enqueue.mock.results[0]?.value).resolves.toBeUndefined();
    expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }))
      .toMatchObject({ workflowId, workflowVersionId: pinned, input, maxDurationMs: 8000, traceId: runId.replaceAll("-", "") });
    const steps = await db.select().from(stepRuns).where(eq(stepRuns.runId, runId)).orderBy(stepRuns.nodeId);
    expect(steps).toMatchObject([
      { nodeId: webhookNode.id, status: "succeeded", input, output: input },
      { nodeId: llmNode.id, status: "queued", attempt: 1, input: null, error: null },
    ]);
    expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, original.id) })).toEqual(original);
    expect(await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, original.id) })).toEqual(originalSteps);
  });

  it("reuses a saved draft snapshot by default and accepts a published version override", async () => {
    const sourceWorkflow = await createTriggerWorkflow();
    const draft = await sourceWorkflow.testRun(smallGraph, null, owner);
    expect(draft.statusCode).toBe(202);
    const originalId = draft.json<{ runId: string }>().runId;
    const original = await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, originalId) });
    expect(original?.workflowVersionId).toEqual(expect.any(String));
    const published = await sourceWorkflow.publish(owner, { draftGraph: fullGraph });
    expect(published.statusCode).toBe(201);
    const { versionId } = published.json<{ versionId: string }>();
    const defaultRun = await rerun(originalId, owner, {});
    expect(defaultRun.statusCode).toBe(202);
    const testId = defaultRun.json<{ runId: string }>().runId;
    const snapshot = await app.inject({ method: "GET", url: `/api/v1/runs/${testId}`, headers: owner });
    expect(snapshot.json().run).toMatchObject({ mode: "test", versionId: original?.workflowVersionId, status: "succeeded" });

    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockRejectedValueOnce(new Error("Redis unavailable"));
    const override = await rerun(originalId, owner, { versionId });
    expect(override.statusCode).toBe(202);
    const { runId } = override.json<{ runId: string }>();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ runId, nodeId: llmNode.id, iteration: 0, attempt: 1 }]);
    expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }))
      .toMatchObject({ workflowVersionId: versionId, input: null, status: "queued" });
    expect(await db.query.stepRuns.findFirst({
      where: eq(stepRuns.runId, runId), orderBy: stepRuns.nodeId,
    })).toMatchObject({ nodeId: triggerNode.id, status: "succeeded", input: null, output: null });
    expect(await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, runId) }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ nodeId: llmNode.id, status: "queued" })]));
  });

  it("rejects malformed reruns, inaccessible runs, and versions outside the workflow", async () => {
    const pinned = await storeVersion(94, smallGraph);
    const [run] = await db.insert(workflowRuns).values({
      workflowId, workflowVersionId: pinned, input: 42, status: "succeeded",
    }).returning();
    if (!run) throw new Error("Expected a source run.");
    const other = await createTriggerWorkflow();
    const published = await other.publish(owner, { draftGraph: smallGraph });
    expect(published.statusCode).toBe(201);
    const foreignId = published.json<{ versionId: string }>().versionId;
    const [draft] = await db.insert(workflowVersions).values({ workflowId, definition: smallGraph }).returning();
    if (!draft) throw new Error("Expected a draft version fixture.");
    const [legacy] = await db.insert(workflowRuns).values({ workflowId, status: "failed" }).returning();
    if (!legacy) throw new Error("Expected a run without a pinned version.");
    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockResolvedValue(undefined);

    expect((await rerun(run.id)).statusCode).toBe(401);
    expect((await rerun(run.id, stranger, { versionId: pinned })).statusCode).toBe(404);
    expect((await rerun(randomUUID(), owner)).statusCode).toBe(404);
    expect((await rerun(legacy.id, owner)).statusCode).toBe(422);
    expect((await rerun("invalid", owner)).statusCode).toBe(400);
    const malformed = await rerun(run.id, owner, { versionId: "invalid" });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.headers["content-type"]).toContain("application/problem+json");
    expect((await rerun(run.id, owner, { input: {} })).statusCode).toBe(400);
    for (const versionId of [foreignId, draft.id, randomUUID()]) {
      expect((await rerun(run.id, owner, { versionId })).statusCode).toBe(404);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  function replay(id: string, headers?: AuthHeaders, payload?: object) {
    return app.inject({ method: "POST", url: `/api/v1/steps/${id}/replay`, headers, payload });
  }

  it("queues only the selected step with its snapshot and defaults to safe mode", async () => {
    const versionId = await storeVersion(95, fullGraph);
    const input = { resolved: [null, false, 0] };
    const trigger = { original: true };
    const original = await persistRun(workflowId, versionId, fullGraph, trigger, { maxDurationMs: 8000 });
    const [source] = await db.update(stepRuns).set({ status: "failed", input, attempt: 2, iteration: 1 })
      .where(and(eq(stepRuns.runId, original.runId), eq(stepRuns.nodeId, llmNode.id)))
      .returning();
    if (!source) throw new Error("Expected a source step.");
    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockImplementationOnce(async ([job]) => {
      if (!job) throw new Error("Expected a replay job.");
      expect(await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, job.runId) })).toMatchObject([
        { nodeId: source.nodeId, status: "queued", input, attempt: 1 },
      ]);
    });

    const response = await replay(source.id, owner);
    expect(response.statusCode).toBe(202);
    const { runId } = response.json<{ runId: string }>();
    expect(runId).not.toBe(original.runId);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ runId, nodeId: source.nodeId, attempt: 1, iteration: 0 }]);
    await expect(enqueue.mock.results[0]?.value).resolves.toBeUndefined();
    expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) })).toMatchObject({
      status: "queued", workflowVersionId: versionId, input: trigger, maxDurationMs: 8000,
      traceId: runId.replaceAll("-", ""),
      replay: { sourceStepId: source.id, contextRunId: original.runId, contextIteration: 1, configOverrides: {}, safeMode: true },
    });
    const snapshot = await app.inject({ method: "GET", url: `/api/v1/runs/${runId}`, headers: owner });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json()).toMatchObject({
      run: { mode: "replay" },
      steps: [{ nodeId: source.nodeId }],
      replaySource: { runId: original.runId, stepId: source.id, nodeId: source.nodeId },
    });
    expect(snapshot.json().run).not.toHaveProperty("sourceStepId");
    expect((await app.inject({ method: "GET", url: `/api/v1/runs/${runId}`, headers: stranger })).statusCode).toBe(404);
    const originalSnapshot = await app.inject({ method: "GET", url: `/api/v1/runs/${original.runId}`, headers: owner });
    expect(originalSnapshot.json()).not.toHaveProperty("replaySource");
    expect(await db.query.stepRuns.findFirst({ where: eq(stepRuns.id, source.id) })).toEqual(source);

    enqueue.mockRejectedValueOnce(new Error("Redis unavailable"));
    const configOverrides = { prompt: "Updated {{ input.resolved }}", temperature: 0 };
    const optedIn = await replay(source.id, owner, { configOverrides, safeMode: false });
    expect(optedIn.statusCode).toBe(202);
    const optedInId = optedIn.json<{ runId: string }>().runId;
    expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, optedInId) })).toMatchObject({
      status: "queued", replay: { configOverrides, safeMode: false },
    });
    expect(await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, optedInId) })).toMatchObject([
      { nodeId: source.nodeId, status: "queued", input },
    ]);
  });

  it("checks replay access, body types and source step eligibility", async () => {
    const versionId = await storeVersion(96, fullGraph);
    const { runId } = await persistRun(workflowId, versionId, fullGraph, null);
    const steps = await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, runId), orderBy: stepRuns.nodeId });
    const [finished, queued] = steps;
    if (!finished || !queued) throw new Error("Expected both source steps.");
    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockResolvedValue(undefined);
    expect((await replay(finished.id)).statusCode).toBe(401);
    expect((await replay(finished.id, stranger)).statusCode).toBe(404);
    expect((await replay(randomUUID(), owner)).statusCode).toBe(404);
    expect((await replay(queued.id, owner)).statusCode).toBe(422);
    expect((await replay("invalid", owner)).statusCode).toBe(400);
    for (const body of [{ safeMode: "false" }, { configOverrides: [] }, { input: {} }]) {
      const invalid = await replay(finished.id, owner, body);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.headers["content-type"]).toContain("application/problem+json");
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("starts a scoped downstream replay only when all required prior results are available", async () => {
    const side = { ...llmNode, id: "side" };
    const merge = { ...llmNode, id: "merge", data: { nodeType: "merge", config: { mode: "all" } } };
    const graph = {
      nodes: [...fullGraph.nodes, side, merge],
      edges: [
        ...fullGraph.edges,
        { id: "start-side", source: triggerNode.id, target: side.id },
        { id: "llm-merge", source: llmNode.id, target: merge.id },
        { id: "side-merge", source: side.id, target: merge.id },
      ],
    };
    const versionId = await storeVersion(98, graph);
    const original = await persistRun(workflowId, versionId, graph, { original: true });
    const input = { data: "saved" };
    const [source] = await db.update(stepRuns).set({ status: "failed", input, inputCaptured: true })
      .where(and(eq(stepRuns.runId, original.runId), eq(stepRuns.nodeId, llmNode.id))).returning();
    if (!source) throw new Error("Expected the source step.");
    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockResolvedValue(undefined);
    const replayFrom = (headers?: AuthHeaders, payload?: object) => app.inject({
      method: "POST", url: `/api/v1/runs/${original.runId}/replay-from/${llmNode.id}`,
      headers, payload,
    });
    expect((await replayFrom()).statusCode).toBe(401);
    expect((await replayFrom(stranger)).statusCode).toBe(404);
    expect((await replayFrom(owner, { stepId: randomUUID() })).statusCode).toBe(404);
    expect((await replayFrom(owner, { safeMode: "false" })).statusCode).toBe(400);
    const unavailable = await replayFrom(owner);
    expect(unavailable.statusCode).toBe(422);
    expect(unavailable.json().detail).toContain("no reusable result");
    expect(enqueue).not.toHaveBeenCalled();

    const output = { side: "reused" };
    await db.update(stepRuns).set({ status: "succeeded", output })
      .where(and(eq(stepRuns.runId, original.runId), eq(stepRuns.nodeId, side.id)));
    const response = await replayFrom(owner, { stepId: source.id, configOverrides: { prompt: "Edited" } });
    expect(response.statusCode).toBe(202);
    const { runId } = response.json<{ runId: string }>();
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ runId, nodeId: source.nodeId, iteration: 0, attempt: 1 }]);
    expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) })).toMatchObject({
      workflowVersionId: versionId,
      replay: { fromNodeId: source.nodeId, sourceStepId: source.id, safeMode: true, configOverrides: { prompt: "Edited" } },
    });
    const steps = await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, runId) });
    expect(steps).toHaveLength(4);
    expect(steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: triggerNode.id, status: "succeeded", output: { original: true } }),
      expect.objectContaining({ nodeId: source.nodeId, status: "queued", input }),
      expect.objectContaining({ nodeId: side.id, status: "succeeded", output }),
      expect.objectContaining({ nodeId: merge.id, status: "pending" }),
    ]));
  });

  it("applies saved replay overrides to the current draft and preserves concurrent changes", async () => {
    const workflow = await createTriggerWorkflow();
    const published = await workflow.publish(owner, { draftGraph: fullGraph });
    expect(published.statusCode).toBe(201);
    const { versionId } = published.json<{ versionId: string }>();
    const original = await persistRun(workflow.id, versionId, fullGraph, { id: 5 });
    const [source] = await db.update(stepRuns).set({
      status: "failed", input: { id: 5 }, inputCaptured: true,
    }).where(and(eq(stepRuns.runId, original.runId), eq(stepRuns.nodeId, llmNode.id))).returning();
    if (!source) throw new Error("Expected a source step.");
    const sourceStepId = source.id;

    vi.spyOn(StepDispatcher.prototype, "enqueue").mockResolvedValue(undefined);
    async function startReplay(configOverrides: Record<string, unknown>) {
      const response = await replay(sourceStepId, owner, { configOverrides });
      expect(response.statusCode).toBe(202);
      return response.json<{ runId: string }>().runId;
    }
    async function finishReplay(id: string) {
      await db.transaction(async (tx) => {
        await tx.update(stepRuns).set({ status: "succeeded", output: "ok" }).where(eq(stepRuns.runId, id));
        await tx.update(workflowRuns).set({ status: "succeeded" }).where(eq(workflowRuns.id, id));
      });
    }
    function applyDraft(id: string, headers?: AuthHeaders) {
      return app.inject({ method: "POST", url: `/api/v1/runs/${id}/apply-to-draft`, headers });
    }
    const snapshot = (id: string) => app.inject({ method: "GET", url: `/api/v1/runs/${id}`, headers: owner });
    const loadDraft = async () => (await app.inject({
      method: "GET", url: `/workflows/${workflow.id}`, headers: owner,
    })).json().workflow.draftGraph;

    const prompt = "Summarize ticket {{ input.id }}";
    const promptRun = await startReplay({ prompt });
    const tempRun = await startReplay({ temperature: 0.2 });
    const emptyRun = await startReplay({});
    expect((await applyDraft(promptRun)).statusCode).toBe(401);
    expect((await applyDraft(promptRun, stranger)).statusCode).toBe(404);
    expect((await applyDraft(original.runId, owner)).statusCode).toBe(422);
    expect((await applyDraft(promptRun, owner)).statusCode).toBe(422);
    expect((await snapshot(promptRun)).json().replaySource.canApplyToDraft).toBe(false);
    await Promise.all([promptRun, tempRun, emptyRun].map(finishReplay));
    expect((await applyDraft(emptyRun, owner)).statusCode).toBe(422);
    expect((await snapshot(emptyRun)).json().replaySource.canApplyToDraft).toBe(false);
    expect((await snapshot(promptRun)).json().replaySource).toEqual({
      runId: original.runId, stepId: source.id, nodeId: source.nodeId, canApplyToDraft: true,
    });

    const otherType = { ...llmNode, data: { nodeType: "javascript", config: { code: "return input;" } } };
    const replacement = { ...fullGraph, nodes: [triggerNode, otherType] };
    await workflow.saveDraft(replacement);
    expect((await applyDraft(promptRun, owner)).statusCode).toBe(409);
    expect(await loadDraft()).toEqual(replacement);

    const editedNode = {
      ...llmNode,
      position: { x: 412, y: 24 },
      data: { ...llmNode.data, label: "Edited draft", config: { ...llmNode.data.config, maxTokens: 768 } },
    };
    const editedDraft = { ...fullGraph, nodes: [triggerNode, editedNode] };
    await workflow.saveDraft(editedDraft);
    const applied = await Promise.all([applyDraft(promptRun, owner), applyDraft(tempRun, owner)]);
    for (const response of applied) {
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ workflowId: workflow.id, nodeId: source.nodeId, updatedAt: expect.any(String) });
    }
    const expected = {
      ...editedDraft,
      nodes: [triggerNode, { ...editedNode, data: {
        ...editedNode.data, config: { ...editedNode.data.config, prompt, temperature: 0.2 },
      } }],
    };
    expect(await loadDraft()).toEqual(expected);
    const repeated = await applyDraft(promptRun, owner);
    expect(repeated.statusCode).toBe(200);
    expect(await loadDraft()).toEqual(expected);
    expect(await db.query.workflowVersions.findMany({ where: eq(workflowVersions.workflowId, workflow.id) }))
      .toMatchObject([{ id: versionId, version: 1, definition: fullGraph }]);
  });

  it("distinguishes a captured null input from a missing snapshot and supports older rows", async () => {
    const versionId = await storeVersion(97, fullGraph);
    const { runId } = await persistRun(workflowId, versionId, fullGraph, null);
    const [captured] = await db.query.stepRuns.findMany({
      where: and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, triggerNode.id)),
    });
    const [missing] = await db.update(stepRuns).set({ status: "failed" })
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, llmNode.id))).returning();
    if (!captured || !missing) throw new Error("Expected two source steps.");
    expect(captured).toMatchObject({ input: null, inputCaptured: true });
    expect(missing).toMatchObject({ input: null, inputCaptured: false });

    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockResolvedValue(undefined);
    const rejected = await replay(missing.id, owner);
    expect(rejected.statusCode).toBe(422);
    expect(rejected.json().detail).toBe("The step has no saved input snapshot.");
    expect(enqueue).not.toHaveBeenCalled();

    // A pre-migration row has no capture flag, so keep its previous replay behavior.
    await db.update(stepRuns).set({ inputCaptured: null }).where(eq(stepRuns.id, missing.id));
    for (const source of [captured, missing]) {
      const response = await replay(source.id, owner);
      expect(response.statusCode).toBe(202);
      const replayRunId = response.json<{ runId: string }>().runId;
      expect(await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, replayRunId) })).toMatchObject([
        { nodeId: source.nodeId, input: null, inputCaptured: true, status: "queued" },
      ]);
    }
  });

  function cancel(id: string, headers?: AuthHeaders) {
    return app.inject({ method: "POST", url: `/api/v1/runs/${id}/cancel`, headers });
  }

  it.each(["queued", "running", "waiting"])("cancels a %s run before signalling Redis", async (status) => {
    const [run] = await db.insert(workflowRuns).values({ workflowId, status }).returning();
    if (!run) throw new Error("Expected a test run.");
    const open = ["pending", "queued", "retrying", "waiting"];
    const future = new Date(Date.now() + 60_000);
    const leaseId = randomUUID();
    await db.insert(stepRuns).values([
      ...open.map((status) => ({
        runId: run.id,
        nodeId: status,
        status,
        retryAt: status === "retrying" ? future : undefined,
        resumeAt: status === "waiting" ? future : undefined,
      })),
      { runId: run.id, nodeId: "running", status: "running", leaseId, leaseExpiresAt: future },
      { runId: run.id, nodeId: "succeeded", status: "succeeded", output: "done" },
    ]);
    const signal = vi.spyOn(StepDispatcher.prototype, "signalRunCancellation")
      .mockImplementationOnce(async (id) => {
        const saved = await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, id) });
        expect(saved).toMatchObject({ status: "cancelled", finishedAt: expect.any(Date) });
        const steps = await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, id) });
        expect(steps).toEqual(expect.arrayContaining([
          ...open.map((nodeId) => expect.objectContaining({
            nodeId, status: "cancelled", finishedAt: expect.any(Date), retryAt: null, resumeAt: null,
          })),
          expect.objectContaining({ nodeId: "running", status: "running", leaseId }),
          expect.objectContaining({ nodeId: "succeeded", status: "succeeded", output: "done" }),
        ]));
      });
    const unauthorized = await cancel(run.id);
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.headers["content-type"]).toContain("application/problem+json");
    expect((await cancel("missing", owner)).statusCode).toBe(400);
    expect((await cancel(run.id, stranger)).statusCode).toBe(404);
    expect(signal).not.toHaveBeenCalled();
    const response = await cancel(run.id.toUpperCase(), owner);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ runId: run.id, status: "cancelled" });
    expect(signal).toHaveBeenCalledExactlyOnceWith(run.id);
    // Assert outside the route's best-effort Redis error handler as well.
    await expect(signal.mock.results[0]?.value).resolves.toBeUndefined();

    const before = await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, run.id) });
    signal.mockRejectedValueOnce(new Error("Redis unavailable"));
    const repeated = await cancel(run.id, owner);
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json()).toEqual(response.json());
    expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, run.id) })).toEqual(before);
  });

  it("leaves a finished run unchanged without signalling Redis", async () => {
    const { runId } = await persistRun(workflowId, await storeVersion(8, smallGraph), smallGraph, {});
    const signal = vi.spyOn(StepDispatcher.prototype, "signalRunCancellation");
    const response = await cancel(runId, owner);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ runId, status: "succeeded" });
    expect(signal).not.toHaveBeenCalled();
  });

  it("rolls back the run when PostgreSQL rejects a step insert", async () => {
    const versionId = await storeVersion(4, fullGraph);
    // PostgreSQL text fields reject NUL, forcing the second insert to fail.
    const invalidId = "bad\u0000id";
    const graph = {
      nodes: [triggerNode, { ...llmNode, id: invalidId }],
      edges: [{ id: "e1", source: triggerNode.id, target: invalidId }],
    };

    await expect(persistRun(workflowId, versionId, graph, {})).rejects.toMatchObject({
      cause: expect.objectContaining({ code: "22021" }),
    });
    expect(await db.query.workflowRuns.findFirst({
      where: eq(workflowRuns.workflowVersionId, versionId),
    })).toBeUndefined();
  });

  async function createTriggerWorkflow() {
    const response = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/workflows`,
      headers: owner,
      payload: { name: "Trigger workflow" },
    });
    expect(response.statusCode).toBe(201);
    const id = response.json<{ workflow: { id: string } }>().workflow.id;
    return {
      id,
      saveDraft: async (graph: unknown) => {
        const saved = await app.inject({
          method: "PATCH",
          url: `/workflows/${id}/draft`,
          headers: owner,
          payload: { graph },
        });
        expect(saved.statusCode).toBe(200);
      },
      publish: (headers?: AuthHeaders, payload?: { draftGraph: unknown }) =>
        app.inject({
          method: "POST",
          url: `/api/v1/workflows/${id}/publish`,
          headers,
          payload,
        }),
      testRun: (draftGraph: unknown, input: unknown, headers?: AuthHeaders) =>
        app.inject({
          method: "POST",
          url: `/api/v1/workflows/${id}/test-runs`,
          headers,
          payload: { draftGraph, input },
        }),
      issue: (headers?: AuthHeaders) =>
        app.inject({
          method: "POST",
          url: `/api/v1/workflows/${id}/triggers`,
          headers,
          payload: { type: "webhook" },
        }),
    };
  }

  function deliverWebhook(webhookPath: string, input: unknown) {
    return app.inject({
      method: "POST",
      url: webhookPath,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify(input),
    });
  }

  function compareVersions(from: string, to: string, headers?: AuthHeaders) {
    return app.inject({ method: "GET", url: `/api/v1/versions/${from}/diff/${to}`, headers });
  }

  it("reports directional node, configuration, and edge changes by ID", async () => {
    const workflow = await createTriggerWorkflow();
    const removedNode = {
      id: "c", position: { x: 420, y: 0 }, data: { nodeType: "delay", config: { seconds: 1 } },
    };
    const addedNode = { ...removedNode, id: "d" };
    const editedNode = {
      ...llmNode,
      position: { x: 288, y: 80 },
      data: { ...llmNode.data, config: { ...llmNode.data.config, prompt: "Welcome {{ input }}" } },
    };
    const removedEdge = { id: "side-c", source: "a", target: "c" };
    const addedEdge = { id: "side-d", source: "a", target: "d" };
    const previousEdge = { id: "next", source: "b", target: "c" };
    const editedEdge = { ...previousEdge, target: "d" };
    const first = await workflow.publish(owner, { draftGraph: {
      nodes: [triggerNode, llmNode, removedNode], edges: [...fullGraph.edges, previousEdge, removedEdge],
    } });
    const second = await workflow.publish(owner, { draftGraph: {
      nodes: [addedNode, editedNode, triggerNode], edges: [addedEdge, editedEdge, ...fullGraph.edges],
    } });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    const { versionId: from } = first.json<{ versionId: string }>();
    const { versionId: to } = second.json<{ versionId: string }>();

    const diff = await compareVersions(from, to.toUpperCase(), owner);
    expect(diff.statusCode).toBe(200);
    expect(diff.headers["cache-control"]).toBe("no-store");
    expect(diff.json()).toEqual({
      from: { id: from, version: 1 },
      to: { id: to, version: 2 },
      nodes: { added: [addedNode], removed: [removedNode], changed: [{ id: "b", before: llmNode, after: editedNode }] },
      edges: { added: [addedEdge], removed: [removedEdge], changed: [{ id: "next", before: previousEdge, after: editedEdge }] },
    });
    const reverse = await compareVersions(to, from, owner);
    expect(reverse.statusCode).toBe(200);
    expect(reverse.json().nodes).toEqual({
      added: [removedNode], removed: [addedNode], changed: [{ id: "b", before: editedNode, after: llmNode }],
    });
    const same = await compareVersions(from, from, owner);
    expect(same.statusCode).toBe(200);
    const empty = { added: [], removed: [], changed: [] };
    expect(same.json()).toMatchObject({ nodes: empty, edges: empty });
  });

  it("scopes comparison to published versions of one accessible workflow", async () => {
    const workflow = await createTriggerWorkflow();
    const other = await createTriggerWorkflow();
    const first = await workflow.publish(owner, { draftGraph: smallGraph });
    const second = await other.publish(owner, { draftGraph: smallGraph });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    const { versionId: id } = first.json<{ versionId: string }>();
    const { versionId: otherId } = second.json<{ versionId: string }>();
    const snapshot = await workflow.testRun(smallGraph, {}, owner);
    expect(snapshot.statusCode).toBe(202);
    const run = await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, snapshot.json().runId) });
    expect(run?.workflowVersionId).toBeTruthy();

    expect((await compareVersions(id, id)).statusCode).toBe(401);
    expect((await compareVersions(id, "invalid", owner)).statusCode).toBe(400);
    expect((await compareVersions(id, id, stranger)).statusCode).toBe(404);
    expect((await compareVersions(id, otherId, owner)).statusCode).toBe(404);
    expect((await compareVersions(randomUUID(), id, owner)).statusCode).toBe(404);
    expect((await compareVersions(id, run!.workflowVersionId!, owner)).statusCode).toBe(404);
  });

  it("compares older graph formats by ID and rejects ambiguous saved graphs", async () => {
    const workflow = await createTriggerWorkflow();
    const before = randomUUID();
    const after = randomUUID();
    const malformed = randomUUID();
    const duplicate = randomUUID();
    const old = { id: "legacy", config: { values: [1, 2] } };
    const updated = { id: "legacy", config: { values: [2, 1] } };
    await db.insert(workflowVersions).values([
      { id: before, workflowId: workflow.id, version: 1, definition: { nodes: [old], edges: [] } },
      { id: after, workflowId: workflow.id, version: 2, definition: { nodes: [updated], edges: [] } },
      { id: malformed, workflowId: workflow.id, version: 3, definition: { nodes: [{}], edges: [] } },
      { id: duplicate, workflowId: workflow.id, version: 4, definition: { nodes: [old, updated], edges: [] } },
    ]);

    const legacy = await compareVersions(before, after, owner);
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json().nodes.changed).toEqual([{ id: "legacy", before: old, after: updated }]);
    expect((await compareVersions(before, malformed, owner)).statusCode).toBe(422);
    expect((await compareVersions(before, duplicate, owner)).statusCode).toBe(422);
  });

  it("lists published versions newest first and restores only the editable draft", async () => {
    const workflow = await createTriggerWorkflow();
    const historyUrl = `/api/v1/workflows/${workflow.id}/versions`;
    const list = (headers?: AuthHeaders) => app.inject({ method: "GET", url: historyUrl, headers });
    const restore = (id: string, headers?: AuthHeaders) => app.inject({
      method: "POST", url: `/api/v1/versions/${id}/restore`, headers,
    });
    expect((await list()).statusCode).toBe(401);
    expect((await list(stranger)).statusCode).toBe(404);
    expect((await list(owner)).json()).toEqual({ versions: [] });

    const first = await workflow.publish(owner, { draftGraph: smallGraph });
    expect(first.statusCode).toBe(201);
    const scheduleGraph = { nodes: [{
      ...triggerNode,
      data: { nodeType: "schedule-trigger", config: { cron: "0 10 * * *", timezone: "UTC" } },
    }], edges: [] };
    const second = await workflow.publish(owner, { draftGraph: scheduleGraph });
    expect(second.statusCode).toBe(201);
    const { versionId: firstId } = first.json<{ versionId: string }>();
    const { versionId: secondId } = second.json<{ versionId: string }>();

    const testRun = await workflow.testRun(smallGraph, {}, owner);
    expect(testRun.statusCode).toBe(202);
    const testRow = await db.query.workflowRuns.findFirst({
      where: eq(workflowRuns.id, testRun.json().runId),
    });
    expect(testRow?.workflowVersionId).toBeTruthy();

    const history = await list(owner);
    expect(history.statusCode).toBe(200);
    expect(history.json().versions).toEqual([
      { id: secondId, version: 2, createdAt: expect.any(String) },
      { id: firstId, version: 1, createdAt: expect.any(String) },
    ]);
    expect((await restore(firstId)).statusCode).toBe(401);
    expect((await restore(firstId, stranger)).statusCode).toBe(404);
    expect((await restore(testRow!.workflowVersionId!, owner)).statusCode).toBe(404);

    await workflow.saveDraft(fullGraph);
    const restored = await restore(firstId, owner);
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toEqual({ id: workflow.id, draftGraph: smallGraph, updatedAt: expect.any(String) });
    const saved = await app.inject({ method: "GET", url: `/workflows/${workflow.id}`, headers: owner });
    expect(saved.json().workflow).toMatchObject({ draftGraph: smallGraph, updatedAt: restored.json().updatedAt });
    expect((await list(owner)).json()).toEqual(history.json());
    expect(await db.query.workflowVersions.findFirst({ where: eq(workflowVersions.id, secondId) }))
      .toMatchObject({ definition: scheduleGraph });
    expect(await db.query.scheduleTriggers.findFirst({ where: eq(scheduleTriggers.workflowId, workflow.id) }))
      .toMatchObject({ workflowVersionId: secondId });
  });

  it("keeps the draft when a legacy version has no usable editor graph", async () => {
    const workflow = await createTriggerWorkflow();
    await workflow.saveDraft(smallGraph);
    const versionId = randomUUID();
    await db.insert(workflowVersions).values({
      id: versionId, workflowId: workflow.id, version: 1, definition: { unsupported: true },
    });
    const restore = await app.inject({ method: "POST", url: `/api/v1/versions/${versionId}/restore`, headers: owner });
    expect(restore.statusCode).toBe(422);
    const saved = await app.inject({ method: "GET", url: `/workflows/${workflow.id}`, headers: owner });
    expect(saved.json().workflow.draftGraph).toEqual(smallGraph);
  });

  it("publishes the current canvas and keeps earlier versions and runs pinned", async () => {
    const workflow = await createTriggerWorkflow();
    await workflow.saveDraft(smallGraph);
    const canvas = {
      ...fullGraph,
      nodes: [triggerNode, {
        ...llmNode,
        data: { ...llmNode.data, config: {
          ...llmNode.data.config,
          prompt: 'Hello {{ default(nodes["a"].output.name, "friend") }}',
        } },
      }],
    };
    const first = await workflow.publish(owner, { draftGraph: canvas });
    expect(first.statusCode).toBe(201);
    const { versionId } = first.json<{ versionId: string }>();
    expect(first.json().version).toBe(1);

    vi.spyOn(StepDispatcher.prototype, "enqueue").mockResolvedValue(undefined);
    const started = await app.inject({
      method: "POST",
      url: `/api/v1/workflows/${workflow.id}/runs`,
      headers: owner,
      payload: { versionId, input: { name: "Ada" } },
    });
    expect(started.statusCode).toBe(202);

    const second = await workflow.publish(owner);
    expect(second.statusCode).toBe(201);
    expect(second.json().version).toBe(2);
    expect(await db.query.workflowVersions.findFirst({ where: eq(workflowVersions.id, versionId) }))
      .toMatchObject({ version: 1, definition: canvas });
    expect(await db.query.workflowVersions.findFirst({ where: eq(workflowVersions.id, second.json().versionId) }))
      .toMatchObject({ version: 2, definition: smallGraph });
    const snapshot = await app.inject({ method: "GET", url: `/api/v1/runs/${started.json().runId}`, headers: owner });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json()).toMatchObject({ run: { versionId }, graph: { nodes: [{ id: "a" }, { id: "b" }] } });
  });

  it("rejects invalid publish settings, expressions, and unavailable credentials", async () => {
    const workflow = await createTriggerWorkflow();
    await workflow.saveDraft(smallGraph);
    expect((await workflow.publish(owner, { draftGraph: null })).statusCode).toBe(400);

    const publishWith = (data: unknown) => workflow.publish(owner, {
      draftGraph: { ...fullGraph, nodes: [triggerNode, { ...llmNode, data }] },
    });
    const invalid = await publishWith({
      ...llmNode.data,
      settings: { ...llmNode.data.settings, maxRetries: 6 },
      config: { ...llmNode.data.config, prompt: 'Hello {{ nodes["b"].output }}' },
    });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "invalid-settings", nodeIds: ["b"] }),
      expect.objectContaining({ code: "bad-reference", nodeIds: ["b"] }),
    ]));
    const unmatched = await publishWith({
      ...llmNode.data,
      config: { ...llmNode.data.config, prompt: "Hello {{ input" },
    });
    expect(unmatched.statusCode).toBe(422);
    expect(unmatched.json().problems[0]).toMatchObject({ code: "bad-reference", nodeIds: ["b"] });

    const unavailable = await publishWith({
      ...llmNode.data,
      config: { ...llmNode.data.config, provider: "openai", credentialId: randomUUID() },
    });
    expect(unavailable.statusCode).toBe(422);
    expect(unavailable.json().problems[0]).toMatchObject({ code: "invalid-credential", nodeIds: ["b"] });
    expect(await db.query.workflowVersions.findFirst({ where: eq(workflowVersions.workflowId, workflow.id) }))
      .toBeUndefined();
    expect((await workflow.publish(owner)).json().version).toBe(1);
  });

  it("checks access and validates test runs before creating a snapshot", async () => {
    const workflow = await createTriggerWorkflow();
    expect((await workflow.testRun(smallGraph, {}, undefined)).statusCode).toBe(401);
    expect((await workflow.testRun(smallGraph, {}, stranger)).statusCode).toBe(404);
    expect((await workflow.testRun(smallGraph, undefined, owner)).statusCode).toBe(400);

    const invalid = await workflow.testRun({ nodes: [], edges: [] }, {}, owner);
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().problems).toEqual([expect.objectContaining({ code: "no-trigger" })]);
    expect(await db.query.workflowVersions.findFirst({
      where: eq(workflowVersions.workflowId, workflow.id),
    })).toBeUndefined();
  });

  it("runs the supplied draft and sample input without publishing or activating a trigger", async () => {
    const workflow = await createTriggerWorkflow();
    await workflow.saveDraft({ nodes: [webhookNode], edges: [] });
    const { webhookPath } = (await workflow.issue(owner)).json<{ webhookPath: string }>();
    const enqueue = vi.spyOn(StepDispatcher.prototype, "enqueue").mockResolvedValue(undefined);

    const started = await workflow.testRun(webhookGraph, false, owner);
    expect(started.statusCode).toBe(202);
    const { runId } = started.json<{ runId: string }>();
    expect(enqueue).toHaveBeenCalledWith([{ runId, nodeId: llmNode.id, iteration: 0, attempt: 1 }]);

    const snapshot = await app.inject({ method: "GET", url: `/api/v1/runs/${runId}`, headers: owner });
    expect(snapshot.statusCode).toBe(200);
    const data = snapshot.json();
    expect(data).toMatchObject({
      run: { workflowId: workflow.id, mode: "test", status: "queued" },
      graph: { nodes: [{ id: webhookNode.id }, { id: llmNode.id }] },
      steps: [{ nodeId: webhookNode.id, output: false }, { nodeId: llmNode.id, status: "queued" }],
    });
    expect(await db.query.workflowVersions.findFirst({
      where: eq(workflowVersions.id, data.run.versionId),
    })).toMatchObject({ version: null, definition: webhookGraph });

    const normalRun = await app.inject({
      method: "POST",
      url: `/api/v1/workflows/${workflow.id}/runs`,
      headers: owner,
      payload: { versionId: data.run.versionId, input: {} },
    });
    expect(normalRun.statusCode).toBe(404);
    expect((await deliverWebhook(webhookPath, {})).statusCode).toBe(422);

    const published = await workflow.publish(owner);
    expect(published.statusCode).toBe(201);
    expect(published.json().version).toBe(1);
    const delivered = await deliverWebhook(webhookPath, {});
    expect(delivered.statusCode).toBe(202);
    expect(await db.query.workflowRuns.findFirst({
      where: eq(workflowRuns.id, delivered.json().runId),
    })).toMatchObject({ workflowVersionId: published.json().versionId, status: "succeeded" });
  });

  it("protects webhook setup and hides tokens from storage and errors", async () => {
    const workflow = await createTriggerWorkflow();
    expect((await workflow.issue()).statusCode).toBe(401);
    expect((await workflow.issue(stranger)).statusCode).toBe(404);
    expect((await workflow.publish()).statusCode).toBe(401);
    expect((await workflow.publish(stranger)).statusCode).toBe(404);
    expect((await workflow.publish(owner)).statusCode).toBe(422);

    const issued = await workflow.issue(owner);
    expect(issued.statusCode).toBe(201);
    expect(issued.headers["cache-control"]).toBe("no-store");
    const { webhookPath } = issued.json<{ webhookPath: string }>();
    expect(webhookPath).toMatch(/^\/hooks\/[a-f0-9]{32}$/);
    const token = webhookPath.split("/").at(-1)!;
    expect(
      await db.query.webhookTriggers.findFirst({
        where: eq(webhookTriggers.workflowId, workflow.id),
      }),
    ).toMatchObject({
      tokenHash: createHash("sha256").update(token).digest("hex"),
    });

    const unpublished = await deliverWebhook(webhookPath, {});
    expect(unpublished.statusCode).toBe(422);
    expect(unpublished.json().instance).toBe("/hooks/:webhookToken");
    expect(unpublished.body).not.toContain(token);
    expect((await deliverWebhook("/hooks/" + "0".repeat(32), {})).statusCode).toBe(404);
    const malformed = await app.inject({
      method: "POST",
      url: webhookPath,
      headers: { "content-type": "application/json" },
      payload: "{",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body).not.toContain(token);

    await workflow.saveDraft(smallGraph);
    expect((await workflow.publish(owner)).statusCode).toBe(201);
    expect((await deliverWebhook(webhookPath, {})).statusCode).toBe(422);
    expect(
      await db.query.workflowRuns.findMany({ where: eq(workflowRuns.workflowId, workflow.id) }),
    ).toEqual([]);
  });

  it("pins deliveries to the latest published version and dispatches after commit", async () => {
    const workflow = await createTriggerWorkflow();
    await workflow.saveDraft(webhookGraph);
    const publishes = await Promise.all([workflow.publish(owner), workflow.publish(owner)]);
    expect(publishes.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    const versions = publishes.map((response) =>
      response.json<{ versionId: string; version: number }>(),
    );
    expect(versions.map(({ version }) => version).sort()).toEqual([1, 2]);
    const latest = versions.find(({ version }) => version === 2);
    expect(latest).toBeDefined();
    await workflow.saveDraft(smallGraph);

    const issued = await workflow.issue(owner);
    const { webhookPath } = issued.json<{ webhookPath: string }>();
    const input = { ticketId: "sample", priority: 2 };
    const enqueue = vi
      .spyOn(StepDispatcher.prototype, "enqueue")
      .mockImplementationOnce(async ([job]) => {
        expect(job).toMatchObject({ nodeId: llmNode.id, iteration: 0, attempt: 1 });
        const run = await db.query.workflowRuns.findFirst({
          where: eq(workflowRuns.id, job!.runId),
        });
        expect(run).toMatchObject({
          workflowVersionId: latest?.versionId,
          input,
          status: "queued",
        });
        const steps = await db.query.stepRuns.findMany({ where: eq(stepRuns.runId, job!.runId) });
        expect(steps).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              nodeId: webhookNode.id,
              status: "succeeded",
              input,
              output: input,
            }),
            expect.objectContaining({ nodeId: llmNode.id, status: "queued" }),
          ]),
        );
      })
      .mockRejectedValueOnce(new Error("Redis unavailable"));

    const delivery = await deliverWebhook(webhookPath, input);
    expect(delivery.statusCode).toBe(202);
    const { runId } = delivery.json<{ runId: string }>();
    expect(enqueue).toHaveBeenNthCalledWith(1, [
      { runId, nodeId: llmNode.id, iteration: 0, attempt: 1 },
    ]);
    await expect(enqueue.mock.results[0]?.value).resolves.toBeUndefined();
    const redisUnavailable = await deliverWebhook(webhookPath, input);
    expect(redisUnavailable.statusCode).toBe(202);
    expect(
      await db.query.workflowRuns.findFirst({
        where: eq(workflowRuns.id, redisUnavailable.json<{ runId: string }>().runId),
      }),
    ).toMatchObject({ status: "queued", input, workflowVersionId: latest?.versionId });

    const manual = await app.inject({
      method: "POST",
      url: `/api/v1/workflows/${workflow.id}/runs`,
      headers: owner,
      payload: { versionId: latest?.versionId, input },
    });
    expect(manual.statusCode).toBe(422);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it("limits concurrent deliveries and revokes the previous path on rotation", async () => {
    const workflow = await createTriggerWorkflow();
    await workflow.saveDraft({ nodes: [webhookNode], edges: [] });
    expect((await workflow.publish(owner)).statusCode).toBe(201);
    const issued = await workflow.issue(owner);
    const { webhookPath } = issued.json<{ webhookPath: string }>();
    await db
      .update(webhookTriggers)
      .set({ requestCount: 59, windowStartedAt: sql`now()` })
      .where(eq(webhookTriggers.workflowId, workflow.id));
    const deliveries = await Promise.all([
      deliverWebhook(webhookPath, "first"),
      deliverWebhook(webhookPath, "second"),
    ]);
    expect(deliveries.map(({ statusCode }) => statusCode).sort()).toEqual([202, 429]);
    expect(deliveries.find(({ statusCode }) => statusCode === 429)?.headers["retry-after"]).toBe(
      "60",
    );
    const accepted = deliveries.find(({ statusCode }) => statusCode === 202);
    const run = await db.query.workflowRuns.findFirst({
      where: eq(workflowRuns.id, accepted!.json<{ runId: string }>().runId),
    });
    expect(run).toMatchObject({
      status: "succeeded",
      input: expect.stringMatching(/^(first|second)$/),
    });

    const rotated = await workflow.issue(owner);
    const newPath = rotated.json<{ webhookPath: string }>().webhookPath;
    expect(newPath).not.toBe(webhookPath);
    expect((await deliverWebhook(webhookPath, {})).statusCode).toBe(404);
    expect((await deliverWebhook(newPath, {})).statusCode).toBe(429);
    await db
      .update(webhookTriggers)
      .set({ windowStartedAt: sql`now() - interval '61 seconds'` })
      .where(eq(webhookTriggers.workflowId, workflow.id));
    expect((await deliverWebhook(newPath, null)).statusCode).toBe(202);
  });

  it("activates, updates, and pauses a schedule only when publishing a valid draft", async () => {
    const workflow = await createTriggerWorkflow();
    const schedule = () =>
      db.query.scheduleTriggers.findFirst({ where: eq(scheduleTriggers.workflowId, workflow.id) });
    const cron = "0 9 * * *";
    const timezone = "Asia/Kolkata";
    const scheduleGraph = (config: unknown) => ({
      nodes: [{ ...triggerNode, data: { nodeType: "schedule-trigger", config } }],
      edges: [],
    });

    await workflow.saveDraft(scheduleGraph({ cron, timezone }));
    expect(await schedule()).toBeUndefined();
    const response = await workflow.publish(owner);
    expect(response.statusCode).toBe(201);
    const first = response.json<{ versionId: string; nextFireAt: string }>();
    expect(first.nextFireAt).toMatch(/T03:30:00\.000Z$/);
    expect(await schedule()).toMatchObject({
      workflowVersionId: first.versionId,
      cron,
      timezone,
      nextFireAt: new Date(first.nextFireAt),
    });

    await workflow.saveDraft(scheduleGraph({ cron, timezone: "Invalid/Zone" }));
    expect((await workflow.publish(owner)).statusCode).toBe(422);
    await workflow.saveDraft(scheduleGraph("invalid settings"));
    expect((await workflow.publish(owner)).statusCode).toBe(422);
    expect(await schedule()).toMatchObject({ workflowVersionId: first.versionId });
    await workflow.saveDraft(scheduleGraph({ cron, timezone }));
    const republished = (await workflow.publish(owner)).json<{
      versionId: string;
      nextFireAt: string;
    }>();
    expect(republished.versionId).not.toBe(first.versionId);
    expect(republished.nextFireAt).toBe(first.nextFireAt);
    expect(await schedule()).toMatchObject({ workflowVersionId: republished.versionId });

    await workflow.saveDraft(scheduleGraph({ cron, timezone: "Asia/Tokyo" }));
    const changed = await workflow.publish(owner);
    expect(changed.statusCode).toBe(201);
    expect(changed.json().nextFireAt).toMatch(/T00:00:00\.000Z$/);
    expect(await schedule()).toMatchObject({ timezone: "Asia/Tokyo" });

    await workflow.saveDraft(scheduleGraph({ cron, timezone, enabled: false }));
    expect((await workflow.publish(owner)).json().nextFireAt).toBeNull();
    expect(await schedule()).toBeUndefined();
    await workflow.saveDraft(scheduleGraph({ cron, timezone }));
    expect((await workflow.publish(owner)).statusCode).toBe(201);
    expect(await schedule()).toBeDefined();
    await workflow.saveDraft(smallGraph);
    expect((await workflow.publish(owner)).statusCode).toBe(201);
    expect(await schedule()).toBeUndefined();
  });

  async function createWorkspaceForKeyTest(headers: AuthHeaders) {
    const response = await app.inject({
      method: "POST",
      url: "/workspaces",
      headers,
      payload: { name: "API key tests" },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ workspace: { id: string } }>().workspace.id;
  }

  const keysPath = (id: string) => `/api/v1/workspaces/${id}/api-keys`;

  function issueKey(id: string, headers?: AuthHeaders) {
    return app.inject({
      method: "POST",
      url: keysPath(id),
      headers,
      payload: { name: "Run integration" },
    });
  }

  it("shows a new key once and restricts metadata and management to workspace owners", async () => {
    const id = await createWorkspaceForKeyTest(owner);
    expect((await issueKey(id)).statusCode).toBe(401);
    expect((await issueKey(id, stranger)).statusCode).toBe(404);
    const member = await db.query.users.findFirst({
      where: eq(users.email, `wf-stranger-${runId}@example.com`),
    });
    if (!member) throw new Error("Expected a workspace member fixture.");
    await db.insert(memberships).values({ workspaceId: id, userId: member.id, role: "member" });
    expect((await issueKey(id, stranger)).statusCode).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: keysPath(id), headers: stranger })).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: keysPath(id),
          headers: owner,
          payload: { name: " " },
        })
      ).statusCode,
    ).toBe(400);

    const created = await issueKey(id, owner);
    expect(created.statusCode).toBe(201);
    expect(created.headers["cache-control"]).toBe("no-store");
    const { key, apiKey } = created.json<{ key: string; apiKey: { id: string; name: string } }>();
    expect(/^traceai_[A-Za-z0-9_-]{43}$/.test(key)).toBe(true);
    expect(apiKey).toMatchObject({ workspaceId: id, name: "Run integration" });
    const stored = await db.query.apiKeys.findFirst({ where: eq(apiKeys.id, apiKey.id) });
    const digest = createHash("sha256").update(key).digest("hex");
    expect(stored?.keyHash).toBe(digest);
    expect(JSON.stringify(stored).includes(key)).toBe(false);
    const listing = await app.inject({ method: "GET", url: keysPath(id), headers: owner });
    expect(listing.statusCode).toBe(200);
    expect(listing.json()).toEqual({ apiKeys: [apiKey] });
    expect(listing.body.includes(key) || listing.body.includes(digest)).toBe(false);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/v1/api-keys/${apiKey.id}`,
          headers: stranger,
        })
      ).statusCode,
    ).toBe(404);
  });

  it("authenticates only run creation and reads, and rejects cross-workspace or revoked keys", async () => {
    const versionId = await storeVersion(1000, smallGraph);
    const created = await issueKey(workspaceId, owner);
    expect(created.statusCode).toBe(201);
    const { key, apiKey } = created.json<{ key: string; apiKey: { id: string } }>();
    const headers = { authorization: `Bearer ${key}` };
    const foreignWorkspaceId = await createWorkspaceForKeyTest(stranger);
    const foreign = await issueKey(foreignWorkspaceId, stranger);
    expect(foreign.statusCode).toBe(201);
    const foreignHeaders = { authorization: `Bearer ${foreign.json<{ key: string }>().key}` };
    const input = { sample: 42 };
    const accepted = await startRun(versionId, input, headers);
    expect(accepted.statusCode).toBe(202);
    const { runId: id } = accepted.json<{ runId: string }>();
    const runPath = `/api/v1/runs/${id}`;
    const read = (auth?: AuthHeaders) => app.inject({ method: "GET", url: runPath, headers: auth });
    const result = await read(headers);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      run: { id, workflowId, versionId, status: "succeeded" },
      steps: [{ nodeId: triggerNode.id, status: "succeeded", output: input }],
    });
    expect((await read(owner)).json()).toEqual(result.json());
    const stepUrl = `${runPath}/steps/${result.json().steps[0].id}`;
    const stepRead = await app.inject({ method: "GET", url: stepUrl, headers: owner });
    expect(stepRead.json()).toMatchObject({ step: { input, output: input, logs: null, error: null } });
    expect((await app.inject({ method: "GET", url: stepUrl, headers })).statusCode).toBe(401);
    expect((await read(stranger)).statusCode).toBe(404);
    expect((await read(foreignHeaders)).statusCode).toBe(404);
    expect((await startRun(versionId, input, foreignHeaders)).statusCode).toBe(404);
    expect((await read()).statusCode).toBe(401);
    expect((await read({ authorization: "Bearer traceai_" + "A".repeat(43) })).statusCode).toBe(
      401,
    );
    expect(
      (await app.inject({ method: "POST", url: runPath + "/cancel", headers })).statusCode,
    ).toBe(401);
    expect((await issueKey(workspaceId, headers)).statusCode).toBe(401);

    const revoked = await app.inject({
      method: "DELETE",
      url: `/api/v1/api-keys/${apiKey.id}`,
      headers: owner,
    });
    expect(revoked.statusCode).toBe(204);
    expect(await db.query.apiKeys.findFirst({ where: eq(apiKeys.id, apiKey.id) })).toBeUndefined();
    expect((await read(headers)).statusCode).toBe(401);
    expect((await startRun(versionId, input, headers)).statusCode).toBe(401);
  });
});
