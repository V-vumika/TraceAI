import { sql } from "drizzle-orm";
import {
  char,
  pgTable,
  text,
  timestamp,
  uuid,
  jsonb,
  integer,
  check,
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
  });
  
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

  export const workflowRuns = pgTable("workflow_runs", {
  id: uuid("id").defaultRandom().primaryKey(),
  workflowId: uuid("workflow_id")
  .notNull()
  .references(() => workflows.id),
  workflowVersionId: uuid("workflow_version_id")
  .references(() => workflowVersions.id),
  status: text("status").notNull(),
  input: jsonb("input"),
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
