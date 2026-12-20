import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  char,
  pgTable,
  text,
  timestamp,
  uuid,
  jsonb,
  integer,
  check,
  foreignKey,
  date,
  numeric,
  primaryKey,
  uniqueIndex,
  index,
  customType,
  } from "drizzle-orm/pg-core";
  
  export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  });
  
  export const workspaces = pgTable("workspaces", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  });
  
  export const memberships = pgTable("memberships", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
  .notNull()
  .references(() => users.id),
  workspaceId: uuid("workspace_id")
  .notNull()
  .references(() => workspaces.id),
  role: text("role").notNull().default("member"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  });

export const auditLogs = pgTable("audit_logs", {
  id: bigserial("id", { mode: "bigint" }).primaryKey(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("audit_logs_workspace_id_idx").on(table.workspaceId, table.id),
  index("audit_logs_actor_idx").on(table.actorId),
  uniqueIndex("audit_logs_publish_gate_block_uidx").on(table.workspaceId, table.targetId)
    .where(sql`${table.action} = 'publish_gate.evaluation_blocked' AND ${table.targetType} = 'evaluation'`),
  check("audit_logs_metadata_check", sql`jsonb_typeof(${table.metadata}) = 'object'`),
]);

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

export const modelPricing = pgTable(
  "model_pricing",
  {
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputPer1m: numeric("input_per_1m", { precision: 18, scale: 8 }).notNull(),
    outputPer1m: numeric("output_per_1m", { precision: 18, scale: 8 }).notNull(),
    effectiveFrom: date("effective_from").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.provider, table.model, table.effectiveFrom] }),
    check("model_pricing_nonnegative_rates", sql`
      ${table.inputPer1m} >= 0 AND ${table.inputPer1m} < 'Infinity'::numeric AND
      ${table.outputPer1m} >= 0 AND ${table.outputPer1m} < 'Infinity'::numeric
    `),
  ],
);

export type ModelPrice = typeof modelPricing.$inferSelect;

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    createdBy: uuid("created_by").notNull().references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("api_keys_workspace_id_idx").on(table.workspaceId)],
);

export const credentials = pgTable("credentials", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id),
  name: text("name").notNull(),
  type: text("type").notNull(),
  ciphertext: bytea("ciphertext").notNull(),
  iv: bytea("iv").notNull(),
  authTag: bytea("auth_tag").notNull(),
  encryptedDek: bytea("encrypted_dek").notNull(),
  keyVersion: integer("key_version").notNull(),
  createdBy: uuid("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  index("credentials_workspace_id_idx").on(table.workspaceId),
]);
  
  export const workflows = pgTable("workflows", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id")
  .notNull()
  .references(() => workspaces.id),
  name: text("name").notNull(),
  description: text("description"),
  definition: jsonb("definition").notNull(),
  draftGraph: jsonb("draft_graph"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  }, (table) => [
    uniqueIndex("workflows_workspace_id_id_uidx").on(table.workspaceId, table.id),
  ]);

export const alertMetrics = ["error_rate", "p95_latency_ms", "cost_usd", "failed_runs"] as const;
export const alertOperators = [">", ">=", "<", "<=", "="] as const;

type AlertChannel =
  | { type: "slack"; webhookCredentialId: string }
  | { type: "email"; to: string[] }
  | { type: "webhook"; webhookCredentialId: string };

export const alertRules = pgTable(
  "alert_rules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    workflowId: uuid("workflow_id"),
    metric: text("metric", { enum: alertMetrics }).notNull(),
    operator: text("operator", { enum: alertOperators }).notNull(),
    threshold: numeric("threshold").notNull(),
    windowMinutes: integer("window_minutes").notNull(),
    cooldownMinutes: integer("cooldown_minutes").default(0).notNull(),
    channels: jsonb("channels").$type<AlertChannel[]>().default([]).notNull(),
    state: text("state", { enum: ["ok", "firing", "resolved"] }).default("ok").notNull(),
    enabled: boolean("enabled").default(true).notNull(),
    lastEvaluatedAt: timestamp("last_evaluated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.workflowId],
      foreignColumns: [workflows.workspaceId, workflows.id],
      name: "alert_rules_workspace_workflow_fk",
    }),
    index("alert_rules_workspace_created_idx").on(table.workspaceId, table.createdAt, table.id),
    check("alert_rules_metric_check", sql`${table.metric} IN ('error_rate', 'p95_latency_ms', 'cost_usd', 'failed_runs')`),
    check("alert_rules_operator_check", sql`${table.operator} IN ('>', '>=', '<', '<=', '=')`),
    check("alert_rules_threshold_check", sql`
      ${table.threshold} >= 0 AND ${table.threshold} < 'Infinity'::numeric
      AND (${table.metric} <> 'error_rate' OR ${table.threshold} <= 1)
    `),
    check("alert_rules_window_check", sql`${table.windowMinutes} BETWEEN 1 AND 43200 AND ${table.cooldownMinutes} >= 0`),
    check("alert_rules_channels_check", sql`jsonb_typeof(${table.channels}) = 'array'`),
    check("alert_rules_state_check", sql`${table.state} IN ('ok', 'firing', 'resolved')`),
  ],
);

export const alertEvents = pgTable(
  "alert_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ruleId: uuid("rule_id").notNull().references(() => alertRules.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["firing", "resolved"] }).notNull(),
    value: numeric("value").notNull(),
    firedAt: timestamp("fired_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    notified: jsonb("notified").$type<unknown[]>().default([]).notNull(),
  },
  (table) => [
    index("alert_events_rule_fired_idx").on(table.ruleId, table.firedAt, table.id),
    check("alert_events_status_check", sql`
      (${table.status} = 'firing' AND ${table.resolvedAt} IS NULL)
      OR (${table.status} = 'resolved' AND ${table.resolvedAt} IS NOT NULL AND ${table.resolvedAt} >= ${table.firedAt})
    `),
    check("alert_events_value_check", sql`${table.value} >= 0 AND ${table.value} < 'Infinity'::numeric`),
    check("alert_events_notified_check", sql`jsonb_typeof(${table.notified}) = 'array'`),
  ],
);

export type SlackAlertDetails = Pick<
  typeof alertRules.$inferSelect,
  "name" | "metric" | "operator" | "threshold" | "windowMinutes" | "workflowId"
> & { value: string };

export const alertSlackDeliveries = pgTable(
  "alert_slack_deliveries",
  {
    eventId: uuid("event_id").notNull().references(() => alertEvents.id, { onDelete: "cascade" }),
    credentialId: uuid("credential_id").notNull(),
    details: jsonb("details").$type<SlackAlertDetails>().notNull(),
    availableAt: timestamp("available_at", { withTimezone: true }),
    leaseId: uuid("lease_id"),
    attempts: integer("attempts").default(0).notNull(),
    firingSentAt: timestamp("firing_sent_at", { withTimezone: true }),
    resolvedSentAt: timestamp("resolved_sent_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.credentialId] }),
    index("alert_slack_deliveries_due_idx").on(table.availableAt, table.eventId, table.credentialId)
      .where(sql`${table.availableAt} IS NOT NULL`),
  ],
);
  
  export const workflowVersions = pgTable("workflow_versions", {
  id: uuid("id").defaultRandom().primaryKey(),
  workflowId: uuid("workflow_id")
  .notNull()
  .references(() => workflows.id),
  // Test runs keep an unnumbered snapshot. Only published versions have a number.
  version: integer("version"),
  definition: jsonb("definition").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  }, (table) => [
  uniqueIndex("workflow_versions_workflow_version_uidx").on(
  table.workflowId,
  table.version,
  ),
  uniqueIndex("workflow_versions_workflow_id_id_uidx").on(table.workflowId, table.id),
  ]);

export const webhookTriggers = pgTable("webhook_triggers", {
  workflowId: uuid("workflow_id")
    .primaryKey()
    .references(() => workflows.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  windowStartedAt: timestamp("window_started_at", { withTimezone: true }).defaultNow().notNull(),
  requestCount: integer("request_count").default(0).notNull(),
});

export const scheduleTriggers = pgTable(
  "schedule_triggers",
  {
    workflowId: uuid("workflow_id")
      .primaryKey()
      .references(() => workflows.id, { onDelete: "cascade" }),
    workflowVersionId: uuid("workflow_version_id")
      .notNull()
      .references(() => workflowVersions.id),
    cron: text("cron").notNull(),
    timezone: text("timezone").notNull(),
    nextFireAt: timestamp("next_fire_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("schedule_triggers_next_fire_at_idx").on(table.nextFireAt)],
);

export type StepReplay = {
  sourceStepId: string;
  contextRunId: string;
  contextIteration: number;
  configOverrides: Record<string, unknown>;
  safeMode: boolean;
  fromNodeId?: string;
};

  export const workflowRuns = pgTable("workflow_runs", {
  id: uuid("id").defaultRandom().primaryKey(),
  workflowId: uuid("workflow_id")
  .notNull()
  .references(() => workflows.id),
  workflowVersionId: uuid("workflow_version_id")
  .references(() => workflowVersions.id),
  status: text("status").notNull(),
  input: jsonb("input"),
  replay: jsonb("replay").$type<StepReplay>(),
  // Keep evaluation mode even if the dataset and its evaluation are later deleted.
  evalRunId: uuid("eval_run_id"),
  evalNodeId: text("eval_node_id"),
  traceId: char("trace_id", { length: 32 })
    .generatedAlwaysAs(sql`replace("id"::text, '-', '')`)
    .notNull(),
  output: jsonb("output"),
  maxDurationMs: integer("max_duration_ms"),
  startedAt: timestamp("started_at"),
  finishedAt: timestamp("finished_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  }, (table) => [
  index("workflow_runs_status_idx").on(table.status),
  index("workflow_runs_workflow_id_idx").on(table.workflowId),
  index("workflow_runs_eval_status_idx").on(table.evalRunId, table.status)
    .where(sql`${table.evalRunId} IS NOT NULL`),
  check("workflow_runs_eval_node_check", sql`${table.evalNodeId} IS NULL OR ${table.evalRunId} IS NOT NULL`),
  ]);
  
  export const stepRuns = pgTable("step_runs", {
  id: uuid("id").defaultRandom().primaryKey(),
  runId: uuid("run_id")
  .notNull()
  .references(() => workflowRuns.id),
  nodeId: text("node_id").notNull(),
  iteration: integer("iteration").notNull().default(0),
  attempt: integer("attempt").notNull().default(1),
  retryAt: timestamp("retry_at", { withTimezone: true }),
  queuedAt: timestamp("queued_at", { withTimezone: true }),
  resumeAt: timestamp("resume_at", { withTimezone: true }),
  leaseId: uuid("lease_id"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  spanId: char("span_id", { length: 16 }),
  status: text("status").notNull(),
  branch: text("branch"),
  input: jsonb("input"),
  // A null flag means the row predates input capture tracking.
  inputCaptured: boolean("input_captured"),
  output: jsonb("output"),
  error: jsonb("error"),
  logs: jsonb("logs").$type<string[]>(),
  startedAt: timestamp("started_at"),
  finishedAt: timestamp("finished_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  }, (table) => [
  uniqueIndex("step_runs_run_node_iteration_uidx").on(
  table.runId,
  table.nodeId,
  table.iteration,
  ),
  index("step_runs_status_idx").on(table.status),
  ]);

export const datasets = pgTable(
  "datasets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    targetWorkflowId: uuid("target_workflow_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.targetWorkflowId],
      foreignColumns: [workflows.workspaceId, workflows.id],
      name: "datasets_workspace_workflow_fk",
    }),
    index("datasets_workspace_created_idx").on(table.workspaceId, table.createdAt, table.id),
    uniqueIndex("datasets_workspace_id_id_uidx").on(table.workspaceId, table.id),
  ],
);

export const datasetItems = pgTable(
  "dataset_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    datasetId: uuid("dataset_id").notNull().references(() => datasets.id, { onDelete: "cascade" }),
    input: jsonb("input").notNull(),
    actualOutput: jsonb("actual_output"),
    expectedOutput: jsonb("expected_output"),
    sourceRunId: uuid("source_run_id").references(() => workflowRuns.id, { onDelete: "set null" }),
    sourceStepId: uuid("source_step_id").references(() => stepRuns.id, { onDelete: "set null" }),
    tags: text("tags").array().default(sql`'{}'::text[]`).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("dataset_items_dataset_created_idx").on(table.datasetId, table.createdAt, table.id),
    uniqueIndex("dataset_items_dataset_id_id_uidx").on(table.datasetId, table.id),
  ],
);

type EvalScorer = { type: string; config: Record<string, unknown> };
type EvalScore = { scorer: string; score: number; passed: boolean; reasoning?: string };

type PublishGateRule = { type: 'absolute'; min_pass_rate: number } | { type: 'relative'; max_drop: number };
type PublishGateSnapshot = {
  rule: PublishGateRule;
  baseVersionId: string | null;
  baselineEvalRunId: string | null;
  itemCount: number;
};

export const publishGates = pgTable(
  "publish_gates",
  {
    workflowId: uuid("workflow_id").primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    datasetId: uuid("dataset_id").notNull(),
    scorers: jsonb("scorers").$type<EvalScorer[]>().notNull(),
    rule: jsonb("rule").$type<PublishGateRule>().notNull(),
    enabled: boolean("enabled").default(true).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.workflowId],
      foreignColumns: [workflows.workspaceId, workflows.id],
      name: "publish_gates_workspace_workflow_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.workspaceId, table.datasetId],
      foreignColumns: [datasets.workspaceId, datasets.id],
      name: "publish_gates_workspace_dataset_fk",
    }),
    index("publish_gates_workspace_dataset_idx").on(table.workspaceId, table.datasetId),
    check("publish_gates_scorers_check", sql`CASE WHEN jsonb_typeof(${table.scorers}) = 'array'
      THEN jsonb_array_length(${table.scorers}) BETWEEN 1 AND 20 ELSE false END`),
    check("publish_gates_rule_check", sql`CASE
      WHEN ${table.rule}->>'type' = 'absolute' AND jsonb_typeof(${table.rule}->'min_pass_rate') = 'number'
        THEN (${table.rule}->>'min_pass_rate')::numeric BETWEEN 0 AND 1 AND NOT (${table.rule} ? 'max_drop')
      WHEN ${table.rule}->>'type' = 'relative' AND jsonb_typeof(${table.rule}->'max_drop') = 'number'
        THEN (${table.rule}->>'max_drop')::numeric BETWEEN 0 AND 1 AND NOT (${table.rule} ? 'min_pass_rate')
      ELSE false END`),
  ],
);

export const evalRuns = pgTable(
  "eval_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    datasetId: uuid("dataset_id").notNull(),
    workflowId: uuid("workflow_id").notNull(),
    versionId: uuid("version_id").notNull(),
    targetType: text("target_type", { enum: ["workflow_version", "node"] }).notNull(),
    nodeId: text("node_id"),
    scorers: jsonb("scorers").$type<EvalScorer[]>().default([]).notNull(),
    status: text("status", { enum: ["queued", "running", "succeeded", "failed", "cancelled"] }).default("queued").notNull(),
    concurrency: integer("concurrency").default(1).notNull(),
    aggregate: jsonb("aggregate").$type<Record<string, unknown>>(),
    triggeredBy: text("triggered_by", { enum: ["manual", "publish_gate"] }).default("manual").notNull(),
    publishGate: jsonb("publish_gate").$type<PublishGateSnapshot>(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.datasetId],
      foreignColumns: [datasets.workspaceId, datasets.id],
      name: "eval_runs_workspace_dataset_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.workspaceId, table.workflowId],
      foreignColumns: [workflows.workspaceId, workflows.id],
      name: "eval_runs_workspace_workflow_fk",
    }),
    foreignKey({
      columns: [table.workflowId, table.versionId],
      foreignColumns: [workflowVersions.workflowId, workflowVersions.id],
      name: "eval_runs_workflow_version_fk",
    }),
    uniqueIndex("eval_runs_id_dataset_id_uidx").on(table.id, table.datasetId),
    index("eval_runs_dataset_created_idx").on(table.datasetId, table.createdAt, table.id),
    check("eval_runs_target_check", sql`
      (${table.targetType} = 'workflow_version' AND ${table.nodeId} IS NULL)
      OR (${table.targetType} = 'node' AND ${table.nodeId} IS NOT NULL AND btrim(${table.nodeId}) <> '')
    `),
    check("eval_runs_status_check", sql`${table.status} IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')`),
    check("eval_runs_trigger_check", sql`${table.triggeredBy} IN ('manual', 'publish_gate')`),
    check("eval_runs_concurrency_check", sql`${table.concurrency} > 0`),
    check("eval_runs_scorers_check", sql`jsonb_typeof(${table.scorers}) = 'array'`),
    check("eval_runs_aggregate_check", sql`jsonb_typeof(${table.aggregate}) = 'object'`),
  ],
);

export const evalResults = pgTable(
  "eval_results",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    evalRunId: uuid("eval_run_id").notNull(),
    datasetId: uuid("dataset_id").notNull(),
    datasetItemId: uuid("dataset_item_id").notNull(),
    runId: uuid("run_id").references(() => workflowRuns.id, { onDelete: "set null" }),
    input: jsonb("input").default(sql`'null'::jsonb`).notNull(),
    expectedOutput: jsonb("expected_output"),
    status: text("status", { enum: ["pending", "running", "succeeded", "failed", "cancelled", "timed_out"] })
      .default("pending").notNull(),
    output: jsonb("output"),
    scores: jsonb("scores").$type<EvalScore[]>().default([]).notNull(),
    passed: boolean("passed"),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
    latencyMs: integer("latency_ms"),
    judgeDeadlineAt: timestamp("judge_deadline_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.evalRunId, table.datasetId],
      foreignColumns: [evalRuns.id, evalRuns.datasetId],
      name: "eval_results_eval_run_dataset_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.datasetId, table.datasetItemId],
      foreignColumns: [datasetItems.datasetId, datasetItems.id],
      name: "eval_results_dataset_item_fk",
    }).onDelete("cascade"),
    uniqueIndex("eval_results_eval_run_item_uidx").on(table.evalRunId, table.datasetItemId),
    uniqueIndex("eval_results_run_id_uidx").on(table.runId),
    index("eval_results_dataset_item_idx").on(table.datasetId, table.datasetItemId),
    check("eval_results_scores_check", sql`jsonb_typeof(${table.scores}) = 'array'`),
    check("eval_results_cost_check", sql`${table.costUsd} >= 0 AND ${table.costUsd} < 'Infinity'::numeric`),
    check("eval_results_latency_check", sql`${table.latencyMs} >= 0`),
    check("eval_results_status_check", sql`${table.status} IN ('pending', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out')`),
  ],
);
