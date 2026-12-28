import Fastify, { FastifyReply, FastifyRequest } from "fastify";
import { STATUS_CODES } from "node:http";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { startTelemetry } from "@traceai/telemetry";
import { config } from "dotenv";
import path from "node:path";
import fastifyJwt from "@fastify/jwt";
import fastifyCookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import { runGateway, runGatewayWebsocketOptions } from "./run-gateway";
import {
  apiKeyWorkspace,
  db,
  users,
  workspaces,
  memberships,
  workflows,
  workflowVersions,
} from "@traceai/db";
import {
  compileGraphForPublish,
  GraphCompilationError,
  selectRunTrigger,
  StepDispatcher,
  createRunEventPublisher,
  stepRedisConnection,
} from "@traceai/engine";
import {
  applyReplayToDraft,
  cancelRun,
  persistRun,
  persistStepReplay,
  persistTestRun,
  readRerunSource,
  readRun,
  readRunStep,
  readRunTraceScope,
  type RunAccess,
  type RunOptions,
} from "./runs";
import { credentialRoutes, validatePublishCredentials } from "./credentials";
import { apiKeyRoutes, readWorkspaceBearer } from "./api-keys";
import { auditLogRoutes, writeAuditLog } from "./audit-log";
import { createClickHouseMetricsReader, workspaceMetricsRoutes } from "./metrics";
import { alertRoutes } from "./alerts";
import { datasetRoutes } from "./datasets";
import { publishGateRoutes } from "./publish-gates";
import { createRunCostReader, createRunErrorReader, readWorkspaceRuns, workspaceRunListRoutes } from "./run-list";
import { createRunSpanReader, createRunTraceReader, createSpanContentReader, runTraceRoutes } from "./run-trace";
import { admitWebhook, issueWebhook, redactWebhookUrl, webhookRoute } from "./webhooks";
import { compareVersionGraphs } from "./version-diff";
import { finishGatedPublish, latestPublishedVersion, publishVersion, readEnabledGate, startGatedPublish } from "./workflow-publish";
import argon2 from "argon2";
import jwt from "jsonwebtoken";
import fastifyCors from "@fastify/cors";
import { nodeDefinitions, workflowTemplates } from "@traceai/nodes";

// ---------------------------------------------------------------------------
// Type augmentation (fixes TS2339 for `app.authenticate` and `request.user.sub`)
// ---------------------------------------------------------------------------
declare module "fastify" {
  interface FastifyInstance {
    authenticate: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
  }
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; email: string };
    user: { sub: string; email: string };
  }
}

config({ path: path.resolve(process.cwd(), "../../.env") });

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().default("127.0.0.1"),
  WEB_ORIGIN: z.url({ protocol: /^https?$/ })
    .default("http://localhost:3000")
    .transform((url) => new URL(url).origin),
  DATABASE_URL: z.string().min(1),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  MASTER_KEY: z.string().optional(),
  INGEST_INTERNAL_URL: z.union([z.literal(""), z.url({ protocol: /^https?$/ })]).optional(),
  INGEST_INTERNAL_TOKEN: z.string().optional(),
  INGEST_PORT: z.coerce.number().int().min(1).max(65535).default(4318),
  CLICKHOUSE_URL: z.union([z.literal(""), z.url({ protocol: /^https?$/ })]).optional(),
  CLICKHOUSE_HOST: z.string().min(1).default("127.0.0.1"),
  CLICKHOUSE_HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(8123),
  CLICKHOUSE_USER: z.string().min(1).default("traceai"),
  CLICKHOUSE_PASSWORD: z.string().default("traceai"),
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  console.error(
    "Invalid environment variables:",
    parsedEnv.error.issues.map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    ),
  );
  process.exit(1);
}

const env = parsedEnv.data;

// ---------------------------------------------------------------------------
// Request schemas
// ---------------------------------------------------------------------------
const signupSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(255).toLowerCase(),
  password: z.string().min(8).max(128),
});

const loginSchema = z.object({
  email: z.string().trim().email().max(255).toLowerCase(),
  password: z.string().min(1).max(128),
});

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(100),
});

const uuidSchema = z.uuid();
const versionDiffParams = z.object({ a: uuidSchema, b: uuidSchema });

const createWorkflowSchema = z.object({
  templateSlug: z.enum(workflowTemplates.map((item) => item.slug)).optional(),
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).optional(),
});

const emptyGraph = { nodes: [], edges: [] };
const graphSchema = z.object({
  nodes: z
    .array(
      z.looseObject({
        id: z.string().min(1),
        position: z.object({ x: z.number(), y: z.number() }),
        data: z.record(z.string(), z.unknown()),
      }),
    )
    .max(500),
  edges: z
    .array(
      z.looseObject({
        id: z.string().min(1),
        source: z.string().min(1),
        target: z.string().min(1),
      }),
    )
    .max(2000),
});

const saveDraftSchema = z.object({ graph: graphSchema });
const publishSchema = z.union([
  z.strictObject({ draftGraph: graphSchema.optional() }),
  z.strictObject({ evalRunId: uuidSchema }),
]);
const testRunSchema = z.object({ input: z.json(), draftGraph: graphSchema });
const createRunSchema = z.object({
  versionId: uuidSchema,
  input: z.json(),
  maxDurationMs: z.number().int().positive().max(2_147_483_647).optional(),
});
const rerunSchema = z.strictObject({ versionId: uuidSchema.optional() });
const stepReplaySchema = z.strictObject({
  configOverrides: z.record(z.string(), z.json()).default({}),
  safeMode: z.boolean().default(true),
});
const replayFromSchema = stepReplaySchema.extend({ stepId: uuidSchema.optional() });
const createWebhookSchema = z.strictObject({ type: z.literal("webhook") });
const webhookInputSchema = z.json();

// ---------------------------------------------------------------------------
// App setup
// ---------------------------------------------------------------------------
const app = Fastify({
  logger: {
    serializers: {
      req: (request: FastifyRequest) => {
        const version = request.headers["accept-version"];
        const path = request.url.split("?")[0] ?? request.url;
        return {
          method: request.method,
          url: /^\/api\/v1\/workspaces\/[^/]+\/runs$/.test(path) ? path : redactWebhookUrl(request.url),
          version: typeof version === "string" ? version : undefined,
          host: request.host,
          remoteAddress: request.ip,
          remotePort: request.socket?.remotePort,
        };
      },
    },
  },
});

export { app };

const stepDispatcher = new StepDispatcher({
  connection: {
    ...stepRedisConnection(process.env),
    connectTimeout: 2000,
    commandTimeout: 3000,
    maxRetriesPerRequest: 1,
    retryStrategy: (times) => times <= 1 ? 100 : null,
  },
});
const runEvents = createRunEventPublisher(process.env);
app.addHook("onClose", async () => {
  runEvents.close();
  await stepDispatcher.close();
});

app.register(fastifyCookie);

app.register(fastifyCors, {
  origin: env.WEB_ORIGIN,
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
});

app.register(fastifyJwt, {
  secret: env.JWT_ACCESS_SECRET,
});
app.register(websocket, runGatewayWebsocketOptions);
app.register(runGateway, { origin: env.WEB_ORIGIN });

app.decorate(
  "authenticate",
  async function (request: FastifyRequest, reply: FastifyReply) {
    try {
      await request.jwtVerify();
    } catch {
      await reply.status(401).send({
        error: "Unauthorized",
      });
    }
  },
);

const requireWorkspaceRole = async (
  userId: string,
  workspaceId: string,
  allowedRoles: string[],
) => {
  const [membership] = await db
    .select({ role: memberships.role })
    .from(memberships)
    .where(
      and(
        eq(memberships.userId, userId),
        eq(memberships.workspaceId, workspaceId),
      ),
    )
    .limit(1);

  if (!membership || !allowedRoles.includes(membership.role)) {
    return null;
  }

  return membership;
};

const problem = (statusCode: number, detail: string, instance: string) => ({
  type: "about:blank",
  title: STATUS_CODES[statusCode] ?? "Error",
  status: statusCode,
  detail,
  instance,
});

app.setErrorHandler((error, request, reply) => {
  const isObject = typeof error === "object" && error !== null;

  const statusCode =
    isObject &&
    "statusCode" in error &&
    typeof error.statusCode === "number" &&
    error.statusCode >= 400 &&
    error.statusCode < 600
      ? error.statusCode
      : 500;

  const instance = redactWebhookUrl(request.url);
  const isWebhook = instance === webhookRoute;
  if (isWebhook) request.log.error({ statusCode }, "Webhook request failed");
  else request.log.error(error);

  let detail =
    statusCode >= 500
      ? "An unexpected error occurred."
      : error instanceof Error
        ? error.message
        : "Request failed.";
  if (isWebhook && statusCode < 500) detail = STATUS_CODES[statusCode] ?? "Webhook request failed.";

  return reply
    .status(statusCode)
    .type("application/problem+json")
    .send(problem(statusCode, detail, instance));
});

app.setNotFoundHandler((request, reply) => {
  const instance = redactWebhookUrl(request.url);
  return reply
    .status(404)
    .type("application/problem+json")
    .send(problem(404, `Route ${request.method} ${instance} not found.`, instance));
});

app.register(credentialRoutes, {
  masterKey: env.MASTER_KEY,
  requireWorkspaceRole,
  problem,
});
app.register(apiKeyRoutes, { requireWorkspaceRole, sendProblem });
app.register(auditLogRoutes, { requireWorkspaceRole, sendProblem });
app.register(alertRoutes, { requireWorkspaceRole, sendProblem });
app.register(datasetRoutes, { requireWorkspaceRole, sendProblem });
app.register(publishGateRoutes, { sendProblem });
const clickHouse = {
  endpoint: env.CLICKHOUSE_URL || `http://${env.CLICKHOUSE_HOST}:${env.CLICKHOUSE_HTTP_PORT}`,
  user: env.CLICKHOUSE_USER,
  password: env.CLICKHOUSE_PASSWORD,
};
app.register(workspaceMetricsRoutes, {
  requireWorkspaceRole,
  sendProblem,
  readMetrics: createClickHouseMetricsReader(clickHouse),
});
app.register(workspaceRunListRoutes, {
  requireWorkspaceRole,
  sendProblem,
  readRuns: readWorkspaceRuns,
  readCosts: createRunCostReader(clickHouse),
  readErrors: createRunErrorReader(clickHouse),
});
app.register(runTraceRoutes, {
  readScope: readRunTraceScope,
  readTrace: createRunTraceReader(clickHouse),
  readSpan: createRunSpanReader(clickHouse, createSpanContentReader(
    env.INGEST_INTERNAL_URL || `http://127.0.0.1:${env.INGEST_PORT}`,
    env.INGEST_INTERNAL_TOKEN,
  )),
  sendProblem,
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get("/health", async () => ({
  status: "ok",
  service: "traceai-api",
  timestamp: new Date().toISOString(),
}));

// Create workspace
app.post(
  "/workspaces",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request, reply) => {
    const parsed = createWorkspaceSchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid workspace details",
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })),
      });
    }

    const userId = request.user.sub;
    const { name } = parsed.data;

    const result = await db.transaction(async (tx) => {
      const [workspace] = await tx
        .insert(workspaces)
        .values({ name })
        .returning();

      if (!workspace) {
        throw new Error("Failed to create workspace.");
      }

      const [membership] = await tx.insert(memberships).values({
        userId,
        workspaceId: workspace.id,
        role: "owner",
      }).returning({ id: memberships.id });
      if (!membership) throw new Error("Failed to create workspace membership.");
      await writeAuditLog(tx, {
        workspaceId: workspace.id, actorId: userId, action: "membership.created", targetType: "membership", targetId: membership.id,
        metadata: { userId, role: "owner" },
      });

      return workspace;
    });

    return reply.status(201).send({
      message: "Workspace created successfully.",
      workspace: result,
    });
  },
);

// Check workspace membership and role
app.get(
  "/workspaces/:workspaceId/access",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request, reply) => {
    const { workspaceId } = request.params as {
      workspaceId: string;
    };

    const userId = request.user.sub;

    const membership = await requireWorkspaceRole(
      userId,
      workspaceId,
      ["owner", "member"],
    );

    if (!membership) {
      return reply.status(403).send({
        error: "You are not a member of this workspace.",
      });
    }

    return reply.send({
      workspaceId,
      role: membership.role,
      access: true,
    });
  },
);

// Finds a workflow and checks that the user may see it.
// Returns null for both "not found" and "not a member",
// so we never reveal that a workflow exists.
async function getWorkflowForUser(userId: string, workflowId: string) {
  const workflow = await db.query.workflows.findFirst({
    where: eq(workflows.id, workflowId),
  });
  if (!workflow) return null;

  const membership = await requireWorkspaceRole(userId, workflow.workspaceId, [
    "owner",
    "member",
  ]);

  return membership ? workflow : null;
}

function sendProblem(reply: FastifyReply, statusCode: number, detail: string, instance: string) {
  return reply
    .status(statusCode)
    .type("application/problem+json")
    .send(problem(statusCode, detail, instance));
}

async function getRunAccess(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<RunAccess | undefined> {
  const key = readWorkspaceBearer(request.headers.authorization);
  if (key) {
    const workspaceId = await apiKeyWorkspace(key);
    if (workspaceId) return { workspaceId };
    sendProblem(reply, 401, "Invalid API key.", request.url);
    return;
  }

  await app.authenticate(request, reply);
  return reply.sent ? undefined : { userId: request.user.sub };
}

function sendGraphProblem(reply: FastifyReply, instance: string, error: GraphCompilationError) {
  if (instance === webhookRoute) {
    return sendProblem(
      reply,
      422,
      "The published version must have one webhook trigger.",
      instance,
    );
  }
  return reply
    .status(422)
    .type("application/problem+json")
    .send({ ...problem(422, error.message, instance), problems: error.problems });
}

async function startVersionRun(
  request: FastifyRequest,
  reply: FastifyReply,
  version: { id: string; workflowId: string; definition: unknown },
  input: unknown,
  options: RunOptions,
) {
  const instance = redactWebhookUrl(request.url);
  const graph = graphSchema.safeParse(version.definition);
  if (!graph.success) {
    return sendProblem(reply, 422, "The workflow version has an invalid graph.", instance);
  }

  try {
    const run = await persistRun(
      version.workflowId,
      version.id,
      graph.data,
      input,
      options,
      runEvents.publish,
    );
    return dispatchRun(request, reply, run);
  } catch (error) {
    if (!(error instanceof GraphCompilationError)) throw error;
    return sendGraphProblem(reply, instance, error);
  }
}

async function dispatchRun(
  request: FastifyRequest,
  reply: FastifyReply,
  { runId, readySteps }: Awaited<ReturnType<typeof persistRun>>,
) {
  try {
    await stepDispatcher.enqueue(readySteps);
  } catch (err) {
    // Queued steps remain durable and the scheduler can recover them.
    request.log.error({ err, runId, readySteps }, "Step dispatch failed after run commit");
  }
  return reply.status(202).send({ runId });
}

// Get one workflow
app.get(
  "/workflows/:workflowId",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request, reply) => {
    const { workflowId } = request.params as { workflowId: string };

    if (!uuidSchema.safeParse(workflowId).success) {
      return reply.status(400).send({ error: "Invalid workflow id." });
    }

    const workflow = await getWorkflowForUser(request.user.sub, workflowId);

    if (!workflow) {
      return reply.status(404).send({ error: "Workflow not found." });
    }

    return reply.send({ workflow });
  },
);

// Create a run from an existing immutable version.
app.post("/api/v1/workflows/:workflowId/runs", async (request, reply) => {
  const access = await getRunAccess(request, reply);
  if (!access) return reply;
  const { workflowId } = request.params as { workflowId: string };
  const parsed = createRunSchema.safeParse(request.body);

  if (!uuidSchema.safeParse(workflowId).success || !parsed.success) {
    return reply
      .status(400)
      .type("application/problem+json")
      .send(
        problem(
          400,
          "A valid workflow ID, versionId and JSON input are required. If provided, maxDurationMs must be an integer between 1 and 2147483647.",
          request.url,
        ),
      );
  }

  const workflow =
    "workspaceId" in access
      ? await db.query.workflows.findFirst({
          columns: { id: true },
          where: and(eq(workflows.id, workflowId), eq(workflows.workspaceId, access.workspaceId)),
        })
      : await getWorkflowForUser(access.userId, workflowId);
  if (!workflow) {
    return reply
      .status(404)
      .type("application/problem+json")
      .send(problem(404, "Workflow not found.", request.url));
  }

  const { versionId, input } = parsed.data;
  const version = await db.query.workflowVersions.findFirst({
    where: and(
      eq(workflowVersions.id, versionId),
      eq(workflowVersions.workflowId, workflow.id),
      isNotNull(workflowVersions.version),
    ),
  });
  if (!version) {
    return reply
      .status(404)
      .type("application/problem+json")
      .send(problem(404, "Workflow version not found.", request.url));
  }

  return startVersionRun(request, reply, version, input, {
    triggerType: "manual-trigger",
    maxDurationMs: parsed.data.maxDurationMs,
  });
});

app.post<{ Params: { workflowId: string } }>(
  "/api/v1/workflows/:workflowId/test-runs",
  { preHandler: async (request) => { await request.jwtVerify(); } },
  async (request, reply) => {
    const { workflowId } = request.params;
    const body = testRunSchema.safeParse(request.body);
    if (!uuidSchema.safeParse(workflowId).success || !body.success) {
      return sendProblem(reply, 400, "A valid workflow ID, JSON input and draft graph are required.", request.url);
    }
    const workflow = await getWorkflowForUser(request.user.sub, workflowId);
    if (!workflow) return sendProblem(reply, 404, "Workflow not found.", request.url);

    try {
      const { draftGraph, input } = body.data;
      const run = await persistTestRun(workflow.id, draftGraph, input, runEvents.publish);
      return dispatchRun(request, reply, run);
    } catch (error) {
      if (!(error instanceof GraphCompilationError)) throw error;
      return sendGraphProblem(reply, request.url, error);
    }
  },
);

app.get<{ Params: { runId: string } }>("/api/v1/runs/:runId", async (request, reply) => {
  const access = await getRunAccess(request, reply);
  if (!access) return reply;
  const { runId } = request.params;
  if (!uuidSchema.safeParse(runId).success) {
    return sendProblem(reply, 400, "Invalid run ID.", request.url);
  }
  const result = await readRun(runId, access);
  if (!result) return sendProblem(reply, 404, "Run not found.", request.url);
  return reply.header("Cache-Control", "no-store").send(result);
});

app.post<{ Params: { runId: string } }>(
  "/api/v1/runs/:runId/rerun",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request, reply) => {
    const { runId } = request.params;
    const parsed = rerunSchema.safeParse(request.body === undefined ? {} : request.body);
    if (!uuidSchema.safeParse(runId).success || !parsed.success) {
      return sendProblem(reply, 400, "A valid run ID and optional versionId are required.", request.url);
    }

    const { versionId } = parsed.data;
    const source = await readRerunSource(runId, request.user.sub, versionId);
    if (!source) return sendProblem(reply, 404, "Run not found.", request.url);
    if (source.isEval) return sendProblem(reply, 422, "Start another dataset evaluation to rerun an evaluation item.", request.url);
    if (!source.versionId) {
      return versionId === undefined
        ? sendProblem(reply, 422, "The run has no saved workflow version. Supply a published versionId.", request.url)
        : sendProblem(reply, 404, "Workflow version not found.", request.url);
    }

    return startVersionRun(
      request,
      reply,
      { id: source.versionId, workflowId: source.workflowId, definition: source.definition },
      source.input,
      { maxDurationMs: source.maxDurationMs ?? undefined },
    );
  },
);

async function sendReplayResult(
  request: FastifyRequest,
  reply: FastifyReply,
  result: Awaited<ReturnType<typeof persistStepReplay>>,
) {
  if (result.status === "missing") return sendProblem(reply, 404, "Step not found.", request.url);
  if (result.status === "snapshot-missing") {
    return sendProblem(reply, 422, "The step has no saved input snapshot.", request.url);
  }
  if (result.status === "upstream-unavailable") {
    return sendProblem(reply, 422, "A step required by the downstream path has no reusable result.", request.url);
  }
  if (result.status === "unavailable") {
    return sendProblem(reply, 422, "Only succeeded or failed steps with a saved workflow version can be replayed.", request.url);
  }
  return dispatchRun(request, reply, result.run);
}

app.post<{ Params: { stepId: string } }>(
  "/api/v1/steps/:stepId/replay",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request, reply) => {
    const { stepId } = request.params;
    const parsed = stepReplaySchema.safeParse(request.body === undefined ? {} : request.body);
    if (!uuidSchema.safeParse(stepId).success || !parsed.success) {
      return sendProblem(
        reply, 400, "A valid step ID, optional configOverrides object and optional safeMode boolean are required.",
        request.url,
      );
    }

    const result = await persistStepReplay(stepId, request.user.sub, parsed.data, runEvents.publish);
    return sendReplayResult(request, reply, result);
  },
);

app.post<{ Params: { runId: string; nodeId: string } }>(
  "/api/v1/runs/:runId/replay-from/:nodeId",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request, reply) => {
    const { runId, nodeId } = request.params;
    const parsed = replayFromSchema.safeParse(request.body === undefined ? {} : request.body);
    if (!uuidSchema.safeParse(runId).success || !nodeId || !parsed.success) {
      return sendProblem(reply, 400, "Valid run and node IDs and replay options are required.", request.url);
    }
    const { stepId, ...options } = parsed.data;
    try {
      const result = await persistStepReplay({ runId, nodeId, stepId }, request.user.sub, options, runEvents.publish);
      return sendReplayResult(request, reply, result);
    } catch (error) {
      if (!(error instanceof GraphCompilationError)) throw error;
      return sendGraphProblem(reply, request.url, error);
    }
  },
);

app.post<{ Params: { runId: string } }>(
  "/api/v1/runs/:runId/apply-to-draft",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request, reply) => {
    const { runId } = request.params;
    if (!uuidSchema.safeParse(runId).success) {
      return sendProblem(reply, 400, "Invalid run ID.", request.url);
    }
    const result = await applyReplayToDraft(runId, request.user.sub);
    if (result.status === "missing") return sendProblem(reply, 404, "Run not found.", request.url);
    if (result.status === "unavailable") {
      return sendProblem(reply, 422, "Use a successful step replay with saved configuration changes.", request.url);
    }
    if (result.status === "conflict") {
      return sendProblem(reply, 409, "The matching node is missing, has changed type, or has invalid draft configuration.", request.url);
    }
    const { workflowId, nodeId, updatedAt } = result;
    return reply.send({ workflowId, nodeId, updatedAt });
  },
);

app.get<{ Params: { runId: string; stepId: string } }>(
  "/api/v1/runs/:runId/steps/:stepId",
  async (request, reply) => {
    try {
      await request.jwtVerify();
    } catch {
      return sendProblem(reply, 401, "Unauthorized.", request.url);
    }
    const { runId, stepId } = request.params;
    if (!uuidSchema.safeParse(runId).success || !uuidSchema.safeParse(stepId).success) {
      return sendProblem(reply, 400, "Valid run and step IDs are required.", request.url);
    }
    const step = await readRunStep(runId, stepId, request.user.sub);
    if (!step) return sendProblem(reply, 404, "Step not found.", request.url);
    return reply.header("Cache-Control", "no-store").send({ step });
  },
);

app.post<{ Params: { workflowId: string } }>(
  "/api/v1/workflows/:workflowId/publish",
  {
    preHandler: async (request) => {
      await request.jwtVerify();
    },
  },
  async (request, reply) => {
    const { workflowId } = request.params;
    if (!uuidSchema.safeParse(workflowId).success) {
      return sendProblem(reply, 400, "A valid workflow ID is required.", request.url);
    }
    const workflow = await getWorkflowForUser(request.user.sub, workflowId);
    if (!workflow) return sendProblem(reply, 404, "Workflow not found.", request.url);

    const body = publishSchema.safeParse(request.body === undefined ? {} : request.body);
    if (!body.success) {
      return sendProblem(reply, 400, "Send a valid draftGraph or a publish evaluation ID.", request.url);
    }

    try {
      const outcome = await db.transaction(async (tx) => {
        // Serialise publishes while allowing run inserts to reference the workflow.
        const [locked] = await tx
          .select({ draftGraph: workflows.draftGraph })
          .from(workflows)
          .where(eq(workflows.id, workflow.id))
          .for("no key update");
        if (!locked) return;
        const latest = await latestPublishedVersion(tx, workflow.id);
        const publishContext = { id: workflow.id, workspaceId: workflow.workspaceId, actorId: request.user.sub };
        if ("evalRunId" in body.data) return finishGatedPublish(tx, publishContext, body.data.evalRunId, latest);
        const graph = graphSchema.safeParse(body.data.draftGraph ?? locked.draftGraph);
        if (!graph.success) return;
        compileGraphForPublish(graph.data);
        const trigger = selectRunTrigger(graph.data);
        await validatePublishCredentials(tx, workflow.workspaceId, graph.data);

        const gate = await readEnabledGate(tx, workflow);
        if (gate) return startGatedPublish(tx, gate, graph.data, latest, publishContext.actorId);
        return publishVersion(tx, publishContext, graph.data, trigger, latest);
      });
      if (!outcome)
        return sendProblem(reply, 422, "The workflow draft has an invalid graph.", request.url);
      reply.header("Cache-Control", "no-store");
      switch (outcome.kind) {
        case "missing-evaluation": return sendProblem(reply, 404, "Publish evaluation not found.", request.url);
        case "pending": return reply.header("Retry-After", "3").code(202).send(outcome.data);
        case "blocked": {
          const status = "status" in outcome ? outcome.status : 422;
          return reply.code(status).type("application/problem+json")
            .send({ ...problem(status, outcome.detail, request.url), ...("data" in outcome ? outcome.data : {}) });
        }
        case "published": return reply.code(201).send(outcome.data);
      }
    } catch (error) {
      if (!(error instanceof GraphCompilationError)) throw error;
      return sendGraphProblem(reply, request.url, error);
    }
  },
);

app.get<{ Params: { workflowId: string } }>(
  "/api/v1/workflows/:workflowId/versions",
  { preHandler: async (request) => { await request.jwtVerify(); } },
  async (request, reply) => {
    const { workflowId } = request.params;
    if (!uuidSchema.safeParse(workflowId).success) {
      return sendProblem(reply, 400, "A valid workflow ID is required.", request.url);
    }
    const workflow = await getWorkflowForUser(request.user.sub, workflowId);
    if (!workflow) return sendProblem(reply, 404, "Workflow not found.", request.url);

    const versions = await db
      .select({ id: workflowVersions.id, version: workflowVersions.version, createdAt: workflowVersions.createdAt })
      .from(workflowVersions)
      .where(and(eq(workflowVersions.workflowId, workflow.id), isNotNull(workflowVersions.version)))
      .orderBy(desc(workflowVersions.version));

    return reply.header("Cache-Control", "no-store").send({ versions });
  },
);

app.get(
  "/api/v1/versions/:a/diff/:b",
  { preHandler: async (request) => { await request.jwtVerify(); } },
  async (request, reply) => {
    const params = versionDiffParams.safeParse(request.params);
    if (!params.success) return sendProblem(reply, 400, "Two valid version IDs are required.", request.url);

    const fromId = params.data.a.toLowerCase();
    const toId = params.data.b.toLowerCase();
    const versions = await db.query.workflowVersions.findMany({
      columns: { id: true, workflowId: true, version: true, definition: true },
      where: and(inArray(workflowVersions.id, [fromId, toId]), isNotNull(workflowVersions.version)),
    });
    const from = versions.find(({ id }) => id === fromId);
    const to = versions.find(({ id }) => id === toId);
    if (!from || !to || from.workflowId !== to.workflowId) {
      return sendProblem(reply, 404, "Workflow versions not found.", request.url);
    }
    const workflow = await getWorkflowForUser(request.user.sub, from.workflowId);
    if (!workflow) return sendProblem(reply, 404, "Workflow versions not found.", request.url);

    const diff = compareVersionGraphs(from.definition, to.definition);
    if (!diff) return sendProblem(reply, 422, "These version graphs cannot be compared.", request.url);

    return reply.header("Cache-Control", "no-store").send({
      from: { id: from.id, version: from.version },
      to: { id: to.id, version: to.version },
      ...diff,
    });
  },
);

app.post<{ Params: { versionId: string } }>(
  "/api/v1/versions/:versionId/restore",
  { preHandler: async (request) => { await request.jwtVerify(); } },
  async (request, reply) => {
    const { versionId } = request.params;
    if (!uuidSchema.safeParse(versionId).success) {
      return sendProblem(reply, 400, "A valid version ID is required.", request.url);
    }
    const version = await db.query.workflowVersions.findFirst({
      columns: { workflowId: true, definition: true },
      where: and(eq(workflowVersions.id, versionId), isNotNull(workflowVersions.version)),
    });
    const workflow = version && await getWorkflowForUser(request.user.sub, version.workflowId);
    if (!version || !workflow) {
      return sendProblem(reply, 404, "Workflow version not found.", request.url);
    }
    if (!graphSchema.safeParse(version.definition).success) {
      return sendProblem(reply, 422, "This version cannot be restored as an editable draft.", request.url);
    }

    const [saved] = await db.update(workflows)
      .set({ draftGraph: version.definition, updatedAt: new Date() })
      .where(eq(workflows.id, workflow.id))
      .returning({ id: workflows.id, draftGraph: workflows.draftGraph, updatedAt: workflows.updatedAt });
    if (!saved) return sendProblem(reply, 404, "Workflow not found.", request.url);
    return reply.send(saved);
  },
);

app.post<{ Params: { workflowId: string } }>(
  "/api/v1/workflows/:workflowId/triggers",
  {
    preHandler: async (request) => {
      await request.jwtVerify();
    },
  },
  async (request, reply) => {
    const { workflowId } = request.params;
    if (
      !uuidSchema.safeParse(workflowId).success ||
      !createWebhookSchema.safeParse(request.body).success
    ) {
      return sendProblem(
        reply,
        400,
        "A valid workflow ID and webhook trigger type are required.",
        request.url,
      );
    }
    const workflow = await getWorkflowForUser(request.user.sub, workflowId);
    if (!workflow) return sendProblem(reply, 404, "Workflow not found.", request.url);

    const webhookPath = await issueWebhook(workflow.id);
    return reply.header("Cache-Control", "no-store").status(201).send({ webhookPath });
  },
);

app.post<{ Params: { webhookToken: string } }>(webhookRoute, async (request, reply) => {
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return sendProblem(
      reply,
      415,
      "Send a request body with Content-Type application/json.",
      webhookRoute,
    );
  }
  const input = webhookInputSchema.safeParse(request.body);
  if (!input.success) return sendProblem(reply, 400, "A JSON body is required.", webhookRoute);

  const admission = await admitWebhook(request.params.webhookToken);
  if (admission.status === "missing") {
    return sendProblem(reply, 404, "Webhook not found.", webhookRoute);
  }
  if (admission.status === "limited") {
    reply.header("Retry-After", "60");
    return sendProblem(reply, 429, "Webhook rate limit exceeded.", webhookRoute);
  }

  const version = await db.query.workflowVersions.findFirst({
    where: and(
      eq(workflowVersions.workflowId, admission.workflowId),
      isNotNull(workflowVersions.version),
    ),
    orderBy: desc(workflowVersions.version),
  });
  if (!version)
    return sendProblem(
      reply,
      422,
      "Publish the workflow before calling its webhook.",
      webhookRoute,
    );

  return startVersionRun(request, reply, version, input.data, { triggerType: "webhook-trigger" });
});

app.post<{ Params: { runId: string } }>(
  "/api/v1/runs/:runId/cancel",
  { preHandler: async (request) => { await request.jwtVerify(); } },
  async (request, reply) => {
    const parsed = uuidSchema.safeParse(request.params.runId);
    if (!parsed.success) {
      return reply
        .status(400)
        .type("application/problem+json")
        .send(problem(400, "Invalid run ID.", request.url));
    }

    const runId = parsed.data.toLowerCase();
    const run = await cancelRun(runId, request.user.sub, runEvents.publish);
    if (!run) {
      return reply
        .status(404)
        .type("application/problem+json")
        .send(problem(404, "Run not found.", request.url));
    }
    if (run.status === "cancelled") {
      try {
        await stepDispatcher.signalRunCancellation(runId);
      } catch (err) {
        request.log.error({ err, runId }, "Redis cancellation signal failed after run commit");
      }
    }
    return reply.send({ runId, status: run.status });
  },
);

// Save the draft graph (autosave)
app.patch(
  "/workflows/:workflowId/draft",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request, reply) => {
    const { workflowId } = request.params as { workflowId: string };

    if (!uuidSchema.safeParse(workflowId).success) {
      return reply.status(400).send({ error: "Invalid workflow id." });
    }

    const workflow = await getWorkflowForUser(request.user.sub, workflowId);

    if (!workflow) {
      return reply.status(404).send({ error: "Workflow not found." });
    }

    const parsed = saveDraftSchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid graph",
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })),
      });
    }

    const [updated] = await db
      .update(workflows)
      .set({ draftGraph: parsed.data.graph, updatedAt: new Date() })
      .where(eq(workflows.id, workflowId))
      .returning({ id: workflows.id, updatedAt: workflows.updatedAt });

    return reply.send({ id: updated?.id, updatedAt: updated?.updatedAt });
  },
);

// List the workspaces of the logged-in user
app.get(
  "/workspaces",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request) => {
    const rows = await db
      .select({
        id: workspaces.id,
        name: workspaces.name,
        role: memberships.role,
      })
      .from(memberships)
      .innerJoin(workspaces, eq(memberships.workspaceId, workspaces.id))
      .where(eq(memberships.userId, request.user.sub));

    return { workspaces: rows };
  },
);

// List the workflows of a workspace
app.get(
  "/workspaces/:workspaceId/workflows",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };

    if (!uuidSchema.safeParse(workspaceId).success) {
      return reply.status(400).send({ error: "Invalid workspace id." });
    }

    const membership = await requireWorkspaceRole(
      request.user.sub,
      workspaceId,
      ["owner", "member"],
    );

    if (!membership) {
      return reply.status(403).send({
        error: "You are not a member of this workspace.",
      });
    }

    const rows = await db
      .select({
        id: workflows.id,
        name: workflows.name,
        description: workflows.description,
        updatedAt: workflows.updatedAt,
      })
      .from(workflows)
      .where(eq(workflows.workspaceId, workspaceId))
      .orderBy(desc(workflows.updatedAt));

    return reply.send({ workflows: rows });
  },
);

// Create workflow
app.post(
  "/workspaces/:workspaceId/workflows",
  { preHandler: (request, reply) => app.authenticate(request, reply) },
  async (request, reply) => {
    const { workspaceId } = request.params as { workspaceId: string };

    if (!uuidSchema.safeParse(workspaceId).success) {
      return reply.status(400).send({ error: "Invalid workspace id." });
    }

    const userId = request.user.sub;

    const membership = await requireWorkspaceRole(userId, workspaceId, [
      "owner",
      "member",
    ]);

    if (!membership) {
      return reply.status(403).send({
        error: "You are not a member of this workspace.",
      });
    }

    const parsed = createWorkflowSchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.status(400).send({
        error: "Invalid workflow details",
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })),
      });
    }

    const template = workflowTemplates.find((item) => item.slug === parsed.data.templateSlug);
    const [workflow] = await db
      .insert(workflows)
      .values({
        workspaceId,
        name: parsed.data.name,
        description: parsed.data.description ?? template?.description,
        definition: emptyGraph,
        draftGraph: template?.graph ?? emptyGraph,
      })
      .returning();

    return reply.status(201).send({
      message: "Workflow created successfully.",
      workflow,
    });
  },
);

// Node catalog
app.get("/api/v1/nodes", async () => ({
  nodes: nodeDefinitions.map(({ type, label, description, category }) => ({
    type,
    label,
    description,
    category,
  })),
}));

// Signup
app.post("/auth/signup", async (request, reply) => {
  const parsed = signupSchema.safeParse(request.body);

  if (!parsed.success) {
    return reply.status(400).send({
      error: "Invalid signup details",
      details: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
  }

  const { name, email, password } = parsed.data;

  const existingUser = await db.query.users.findFirst({
    where: (table, { eq }) => eq(table.email, email),
  });

  if (existingUser) {
    return reply.status(409).send({
      error: "An account with this email already exists.",
    });
  }

  const passwordHash = await argon2.hash(password);

  const [user] = await db
    .insert(users)
    .values({ name, email, passwordHash })
    .returning({
      id: users.id,
      name: users.name,
      email: users.email,
      createdAt: users.createdAt,
    });

  return reply.status(201).send({
    message: "Account created successfully.",
    user,
  });
});

// Login
app.post("/auth/login", async (request, reply) => {
  const parsed = loginSchema.safeParse(request.body);

  if (!parsed.success) {
    return reply.status(400).send({
      error: "Invalid login details",
      details: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
  }

  const { email, password } = parsed.data;

  const user = await db.query.users.findFirst({
    where: (table, { eq }) => eq(table.email, email),
  });

  if (!user || user.passwordHash === "DISABLED_DEMO_ACCOUNT") {
    return reply.status(401).send({
      error: "Invalid email or password.",
    });
  }

  const passwordMatches = await argon2.verify(user.passwordHash, password);

  if (!passwordMatches) {
    return reply.status(401).send({
      error: "Invalid email or password.",
    });
  }

  const accessToken = app.jwt.sign(
    { sub: user.id, email: user.email },
    { expiresIn: "15m" },
  );

  const refreshToken = jwt.sign(
    { sub: user.id, email: user.email, type: "refresh" },
    env.JWT_REFRESH_SECRET,
    { expiresIn: "7d" },
  );

  reply.setCookie("traceai_refresh", refreshToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/auth",
    maxAge: 7 * 24 * 60 * 60,
  });

  return reply.status(200).send({
    message: "Login successful.",
    accessToken,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
    },
  });
});

// Refresh access token
app.post("/auth/refresh", async (request, reply) => {
  const refreshToken = request.cookies.traceai_refresh;

  if (!refreshToken) {
    return reply.status(401).send({
      error: "Refresh token missing.",
    });
  }

  try {
    const payload = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET);

    if (
      typeof payload === "string" ||
      payload.type !== "refresh" ||
      typeof payload.sub !== "string" ||
      typeof payload.email !== "string"
    ) {
      reply.clearCookie("traceai_refresh", { path: "/auth" });

      return reply.status(401).send({
        error: "Invalid refresh token.",
      });
    }

    const accessToken = app.jwt.sign(
      { sub: payload.sub, email: payload.email },
      { expiresIn: "15m" },
    );

    return reply.status(200).send({ accessToken });
  } catch {
    reply.clearCookie("traceai_refresh", { path: "/auth" });

    return reply.status(401).send({
      error: "Invalid or expired refresh token.",
    });
  }
});

// Logout
app.post("/auth/logout", async (_request, reply) => {
  reply.clearCookie("traceai_refresh", {
    path: "/auth",
  });

  return reply.status(200).send({
    message: "Logged out successfully.",
  });
});

// ---------------------------------------------------------------------------
// Startup / shutdown
// ---------------------------------------------------------------------------
const start = async () => {
  const stopTelemetry = startTelemetry("traceai-api");
  if (stopTelemetry) app.addHook("onClose", stopTelemetry);
  try {
    await app.listen({
      port: env.PORT,
      host: env.HOST,
    });
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
};

const shutdown = async (signal: string) => {
  app.log.info(`Received ${signal}, shutting down...`);

  try {
    await app.close();
    process.exit(0);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

if (process.env.NODE_ENV !== "test") {
  void start();
}
