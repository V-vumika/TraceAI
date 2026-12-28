# Architecture

**Product:** AI Workflow Automation & Observability Platform (working title — name TBD)
**Companion docs:** `prd.md` (requirements), `workflow.md` (user journeys and system flows)

---

## 1. Architecture Overview

### 1.1 Principles

1. **PostgreSQL is the source of truth for execution state.** Redis delivers work; it never owns state. Any job can be lost and the system still recovers.
2. **Execution and observability are decoupled.** Tracing is asynchronous and can never fail or slow a run.
3. **Stateless services scale horizontally.** API, workers, and ingest each scale independently.
4. **One node interface.** Every node type is a schema plus an executor implementing the same contract.
5. **Safe by default.** Credentials are decrypted only in workers, code runs in a sandbox, and replays mock side effects.
6. **Measurable.** Every component exports metrics; every claim in the README is backed by a reproducible benchmark.

### 1.2 System Diagram

```mermaid
flowchart TB
    subgraph Client
        WEB[Web App<br/>Next.js + React Flow]
        EXTC[External callers<br/>webhooks / REST API / SDKs]
    end

    subgraph Edge
        LB[Reverse proxy / Load balancer<br/>TLS, rate limiting]
    end

    subgraph Services
        API[API Service<br/>Fastify · REST + WebSocket gateway]
        WRK[Worker Service<br/>Execution engine + node executors]
        SCH[Scheduler Service<br/>cron triggers · reconciler · alert evaluator]
        ING[Ingest Service<br/>OTLP receiver · redaction · cost]
        TW[Trace Writer<br/>Redis Streams → ClickHouse]
        SBX[Python Sandbox Pool<br/>gVisor containers · P2]
    end

    subgraph Data
        PG[(PostgreSQL 16<br/>+ pgvector)]
        RD[(Redis 7<br/>BullMQ · Pub/Sub · Streams · cache)]
        CH[(ClickHouse<br/>traces & analytics)]
        S3[(Object Storage<br/>S3 / MinIO)]
    end

    subgraph External
        LLM[LLM Providers<br/>OpenAI · Anthropic · Gemini · Ollama]
        APIS[3rd-party APIs<br/>Slack · Email · HTTP targets]
    end

    WEB --> LB
    EXTC --> LB
    LB --> API
    LB --> ING
    API <--> PG
    API <--> RD
    API --> CH
    API --> S3
    SCH <--> PG
    SCH <--> RD
    SCH --> CH
    WRK <--> PG
    WRK <--> RD
    WRK --> S3
    WRK --> LLM
    WRK --> APIS
    WRK --> SBX
    WRK -- OTLP --> ING
    ING --> RD
    RD --> TW
    TW --> CH
    TW --> S3
```

### 1.3 Services

| Service | Responsibility | Scales by | Runtime |
|---------|----------------|-----------|---------|
| **web** | UI: canvas, run views, trace viewer, dashboards, datasets, evals | CDN / replicas | Next.js (App Router) |
| **api** | REST API, auth, RBAC, workflow CRUD, run creation, webhooks, replay, evals, WebSocket gateway for live updates | CPU / request rate | Node.js + Fastify |
| **worker** | Pulls step jobs from BullMQ, executes nodes, persists state, advances runs, emits spans | Queue depth | Node.js |
| **scheduler** | Cron trigger firing (leader-elected), reconciler loop, alert evaluator, retention jobs | Single active leader + standby | Node.js |
| **ingest** | Receives OTLP spans (internal + external SDKs), validates, redacts PII, computes cost, writes to Redis Streams | Spans/sec | Node.js (Go rewrite optional) |
| **trace-writer** | Consumes Redis Streams, fetches offloaded batches, bulk-inserts spans into ClickHouse | Stream lag | Node.js, run separately from ingest |
| **python-sandbox** *(P2)* | Executes Python code nodes in isolated containers | Pool size | gVisor (`runsc`) containers |

---

## 2. Tech Stack and Rationale

| Layer | Choice | Why |
|-------|--------|-----|
| Language | **TypeScript** (strict) everywhere | One language across UI, API, engine, SDK; shared types |
| Monorepo | **pnpm workspaces + Turborepo** | Fast installs, shared packages, cached builds |
| Frontend | **Next.js, React, Tailwind, shadcn/ui** | Fast UI development; SSR for auth pages |
| Canvas | **React Flow (@xyflow/react)** | Production-grade node editor (pan/zoom, custom nodes, edges) |
| State (client) | **Zustand** (+ TanStack Query for server state) | Simple local graph state; cached server data |
| Code editor | **Monaco Editor** | Code nodes, JSON inputs, prompt editing |
| Charts / tables | **Recharts**, **TanStack Table** | Dashboards, run lists |
| API | **Fastify** + **Zod** validation + OpenAPI generation | Fast, schema-first, typed |
| ORM / migrations | **Drizzle ORM** + drizzle-kit | Type-safe SQL, explicit queries for engine hot paths |
| Execution queue | **BullMQ** on Redis | Delayed jobs, retries, stalled-job detection, rate limiting, mature |
| Primary DB | **PostgreSQL 16** | Transactions and row locks for the state machine; JSONB for graphs/outputs |
| Vector search | **pgvector** | Knowledge-base retrieval without another database |
| Trace store | **ClickHouse** | Columnar, compressed, very fast aggregates over millions of spans |
| Stream buffer | **Redis Streams** | Decouples ingest from ClickHouse writes; consumer groups; backpressure |
| Object storage | **S3** (MinIO locally) | Large payloads, uploaded documents, exports |
| Telemetry | **OpenTelemetry SDK** (OTLP/HTTP) + GenAI semantic conventions | Standard format; external SDK compatibility |
| JS sandbox | **isolated-vm** | Separate V8 isolates with memory and CPU-time limits |
| Python sandbox *(P2)* | **Docker + gVisor** | Kernel-level isolation for untrusted code |
| Auth | **Auth.js** (web) + JWT access tokens for API; workspace API keys | OAuth (GitHub/Google) + email |
| LLM access | Provider APIs behind an internal **LLM adapter** interface | One interface; easy provider switching; uniform token/cost capture |
| Testing | **Vitest**, **Playwright**, **k6**, **fast-check** | Unit, E2E, load, property-based |
| Platform metrics | **prom-client → Prometheus → Grafana** | Monitor the platform itself |
| Containers / CI | **Docker**, **Docker Compose**, **GitHub Actions**, **Trivy** | Reproducible dev, automated checks |
| Deploy | **AWS** (ECS Fargate or EC2) + RDS + ElastiCache + S3; ClickHouse on EC2 or ClickHouse Cloud | Managed data stores, containerized services |

---

## 3. Repository Structure

```
/
├── apps/
│   ├── web/                    # Next.js frontend
│   │   ├── app/                # routes: (auth), workflows/[id], runs/[id], datasets, evals, dashboards, settings
│   │   ├── components/
│   │   │   ├── canvas/         # React Flow canvas, custom node components, edge types
│   │   │   ├── node-config/    # schema-driven config forms
│   │   │   ├── trace/          # waterfall, span tree, span detail
│   │   │   └── charts/
│   │   └── lib/                # api client, websocket client, stores
│   ├── api/                    # Fastify API + WebSocket gateway
│   │   └── src/{routes,services,auth,ws,plugins}
│   ├── worker/                 # BullMQ consumers and run scheduling (advance)
│   ├── scheduler/              # cron triggers, reconciler, alert evaluator, retention
│   └── ingest/                 # OTLP receiver + trace writer
├── packages/
│   ├── engine/                 # graph compiler, retry policy, expression resolver, job dispatcher
│   ├── nodes/                  # node definitions: schema + executor per node type
│   ├── llm/                    # provider adapters, pricing table, token accounting
│   ├── db/                     # Drizzle schema, migrations, query helpers, state transitions
│   ├── clickhouse/             # ClickHouse schema, migrations, query builders
│   ├── telemetry/              # OTel setup, span helpers, semantic attribute constants
│   ├── sandbox/                # isolated-vm runner, python sandbox client
│   ├── crypto/                 # envelope encryption for credentials
│   ├── shared/                 # types, zod schemas, constants, error classes
│   ├── sdk-ts/                 # external tracing SDK (P2)
│   └── ui/                     # shared UI primitives
├── sdk-python/                 # external tracing SDK (P2)
├── infra/
│   ├── docker/                 # Dockerfiles
│   ├── compose/                # docker-compose.yml (dev), docker-compose.bench.yml
│   ├── terraform/              # AWS infra (optional)
│   └── grafana/                # dashboards as JSON
├── bench/
│   ├── k6/                     # load scenarios
│   ├── chaos/                  # worker-kill scripts + invariant checker
│   └── ingest/                 # span generator + query benchmarks
├── docs/                       # prd.md, workflow.md, architecture.md, ADRs, benchmark reports
└── .github/workflows/          # CI pipelines
```

---

## 4. Data Model — PostgreSQL

### 4.1 Entity Relationships

```mermaid
erDiagram
    users ||--o{ memberships : has
    workspaces ||--o{ memberships : has
    workspaces ||--o{ workflows : owns
    workspaces ||--o{ credentials : owns
    workspaces ||--o{ api_keys : owns
    workspaces ||--o{ datasets : owns
    workspaces ||--o{ knowledge_bases : owns
    workspaces ||--o{ alert_rules : owns
    workflows ||--o{ workflow_versions : has
    workflows ||--o| webhook_triggers : has
    workflows ||--o| schedule_triggers : has
    workflow_versions ||--o| schedule_triggers : pins
    workflow_versions ||--o{ runs : executes
    runs ||--o{ step_runs : contains
    runs ||--o{ approvals : may_have
    datasets ||--o{ dataset_items : contains
    datasets ||--o{ eval_runs : evaluated_by
    workflow_versions ||--o{ eval_runs : targets
    eval_runs ||--o{ eval_results : produces
    dataset_items ||--o{ eval_results : scored_in
    runs |o--o| eval_results : executes
    knowledge_bases ||--o{ kb_documents : contains
    kb_documents ||--o{ kb_chunks : split_into
    alert_rules ||--o{ alert_events : fires
```

### 4.2 Tables (key columns)

```sql
-- Identity & tenancy -------------------------------------------------------
users(id uuid pk, email citext unique, name, password_hash null, avatar_url,
      created_at)

workspaces(id uuid pk, name, slug unique, retention_days int default 30,
           redaction_rules jsonb, created_at)

memberships(workspace_id fk, user_id fk, role text check (role in ('owner','editor','viewer')),
            created_at, primary key (workspace_id, user_id))

api_keys(id uuid pk, workspace_id fk, name, key_hash text unique,
         created_by fk, created_at)
-- Planned API key fields: scopes, last_used_at, expires_at.

credentials(id uuid pk, workspace_id fk, name, type text,             -- 'openai','anthropic','http_bearer','slack',...
            ciphertext bytea, iv bytea, auth_tag bytea,
            encrypted_dek bytea, key_version int,                     -- envelope encryption
            created_by fk, created_at, updated_at)

-- Workflows -----------------------------------------------------------------
workflows(id uuid pk, workspace_id fk, name, description,
          draft_graph jsonb,                                         -- autosaved draft
          published_version_id fk null, created_by fk, created_at, updated_at)

workflow_versions(id uuid pk, workflow_id fk, version int,
                  graph jsonb not null,                              -- immutable compiled graph
                  status text check (status in ('draft_snapshot','published','archived')),
                  note text, created_by fk, created_at,
                  unique (workflow_id, version))

webhook_triggers(workflow_id uuid pk fk, token_hash text unique,
                 window_started_at timestamptz, request_count int)

schedule_triggers(workflow_id uuid pk fk, workflow_version_id fk, cron text,
                  timezone text, next_fire_at timestamptz indexed)

-- Execution -----------------------------------------------------------------
runs(id uuid pk, workspace_id fk, workflow_id fk, version_id fk,
     status text,          -- queued|running|waiting|succeeded|failed|cancelled|timed_out
     mode text,            -- production|test|replay|eval
     trigger_type text, input jsonb, output jsonb null, error jsonb null,
     trace_id char(32),    -- OTel trace id
     parent_run_id fk null, replay_of_step_id fk null, eval_run_id fk null,
     safe_mode bool default false,
     max_duration_ms int, started_at, finished_at, created_at,
     total_cost_usd numeric(12,6) default 0, total_tokens int default 0)
  index (workspace_id, created_at desc), index (workflow_id, status), index (status) where status in ('queued','running','waiting')

step_runs(id uuid pk, run_id fk, node_id text, node_type text,
          iteration int default 0,                                    -- loop iteration
          status text,      -- pending|queued|running|retrying|waiting|succeeded|failed|skipped|cancelled
          branch text null,                                          -- selected outgoing handle on success
          attempt int default 1,    -- current or scheduled attempt, one-based
          retry_at timestamptz null,
          input jsonb null,                                          -- resolved input snapshot
          input_captured bool null,                                  -- whether the input was saved (unknown for older rows)
          output jsonb null, output_ref text null,                    -- S3 key if large
          error jsonb null,                                          -- {type, message, retryable, details}
          lease_id uuid null,                                        -- unique to each claim
          lease_expires_at timestamptz null,                          -- worker lease
          resume_at timestamptz null,                                 -- for delays
          span_id char(16) null,
          queued_at, started_at, finished_at, duration_ms int,
          cost_usd numeric(12,6) default 0, tokens_in int default 0, tokens_out int default 0,
          unique (run_id, node_id, iteration))
  index (run_id), index (status, lease_expires_at), index (status, resume_at)

approvals(id uuid pk, run_id fk, step_run_id fk, token_hash text unique,
          status text check (status in ('pending','approved','rejected','expired')),
          decided_by fk null, comment text, expires_at, decided_at, created_at)

-- Datasets & evals ---------------------------------------------------------
datasets(id uuid pk, workspace_id fk, name, description, target_workflow_id fk null, created_at, updated_at)

dataset_items(id uuid pk, dataset_id fk, input jsonb, actual_output jsonb null, expected_output jsonb null,
              source_run_id fk null, source_step_id fk null, tags text[], created_at, updated_at)

eval_runs(id uuid pk, workspace_id, dataset_id fk, workflow_id fk,
          target_type text check (target_type in ('workflow_version','node')),
          version_id fk, node_id text null, scorers jsonb,             -- [{type, config}]
          status text, concurrency int,
          aggregate jsonb null,                                       -- {pass_rate, mean_score, cost, p50_latency,...}
          triggered_by text check (triggered_by in ('manual','publish_gate')), publish_gate jsonb null,
          started_at, finished_at, created_at)

eval_results(id uuid pk, eval_run_id fk, dataset_id, dataset_item_id fk, run_id fk null,
             input jsonb, expected_output jsonb null, status text,
             output jsonb, scores jsonb,                              -- [{scorer, score, passed, reasoning}]
             passed bool, cost_usd numeric(12,6), latency_ms int, judge_deadline_at null, created_at)

publish_gates(workflow_id fk pk, workspace_id, dataset_id fk, scorers jsonb,
              rule jsonb,          -- {type:'absolute', min_pass_rate:0.9} | {type:'relative', max_drop:0.05}
              enabled bool)

-- Knowledge bases ------------------------------------------------------------
knowledge_bases(id uuid pk, workspace_id fk, name, embedding_model text, dims int, created_at)
kb_documents(id uuid pk, kb_id fk, filename, s3_key, status text, chunk_count int, created_at)
kb_chunks(id uuid pk, document_id fk, kb_id fk, content text, metadata jsonb,
          embedding vector(1536))
  index using hnsw (embedding vector_cosine_ops)

-- Alerts, pricing, audit ----------------------------------------------------
alert_rules(id uuid pk, workspace_id fk, name, workflow_id fk null,
            metric text,           -- error_rate|p95_latency_ms|cost_usd|failed_runs
            operator text, threshold numeric, window_minutes int, cooldown_minutes int,
            channels jsonb,        -- [{type:'slack', webhookCredentialId}, {type:'email', to:[...]}]
            state text default 'ok', enabled bool, last_evaluated_at timestamptz null,
            created_at, updated_at)

alert_events(id uuid pk, rule_id fk, status text check (status in ('firing','resolved')),
             value numeric, fired_at, resolved_at, notified jsonb)

alert_slack_deliveries(event_id fk, credential_id uuid, details jsonb, available_at,
                       lease_id uuid null, attempts int, firing_sent_at, resolved_sent_at,
                       primary key (event_id, credential_id))

model_pricing(provider text, model text, input_per_1m numeric, output_per_1m numeric,
              effective_from date, primary key (provider, model, effective_from))

audit_logs(id bigserial pk, workspace_id fk, actor_id fk null, action text,
           target_type text, target_id text, metadata jsonb, created_at)
```

### 4.3 Workflow Graph JSON (stored in `draft_graph` and `workflow_versions.graph`)

```json
{
  "schemaVersion": 1,
  "nodes": [
    { "id": "trigger", "type": "trigger.webhook", "position": {"x": 0, "y": 0}, "config": {} },
    { "id": "classify", "type": "ai.classifier", "position": {"x": 300, "y": 0},
      "config": {
        "credentialId": "00000000-0000-4000-8000-000000000001", "model": "gpt-4o-mini",
        "text": "{{trigger.body.message}}",
        "labels": ["billing", "bug", "feature", "other"]
      },
      "settings": { "timeoutMs": 30000, "retry": {"maxAttempts": 3, "backoff": "exponential", "baseDelayMs": 1000}, "continueOnError": false }
    },
    { "id": "route", "type": "logic.switch", "config": { "value": "{{nodes.classify.output.label}}", "cases": ["billing", "bug"] } }
  ],
  "edges": [
    { "id": "e1", "source": "trigger", "target": "classify" },
    { "id": "e2", "source": "classify", "target": "route" },
    { "id": "e3", "source": "route", "sourceHandle": "bug", "target": "extract" }
  ]
}
```

On publish, the API **compiles** the graph to confirm its execution order and checks the syntax and upstream node references in expressions. PostgreSQL keeps the validated graph as an immutable numbered version. The worker builds and caches scheduling metadata from that version on first use.

---

## 5. Data Model — ClickHouse (Observability)

### 5.1 Spans Table

The [spans migration](../packages/clickhouse/migrations/001_spans.sql) creates the `traceai.spans` MergeTree table. It partitions spans by UTC month and orders them by workspace, hour, workflow, trace, and span. The trace ID Bloom filter and the error-message token index support trace lookup and error search.

- Trace and span IDs use fixed-width hex strings. Parent, workflow, version, run, and step-run IDs are nullable so root and external spans can omit unavailable IDs.
- Start and end times retain microsecond precision in UTC. Each span stores its name, status, duration, attempt, node information, and mode.
- GenAI provider and model have dedicated columns. Token counts use 64-bit integers. Missing usage and an unknown cost stay null, and a known free call can store zero.
- Redacted input and output use ZSTD compression. `payload_bucket` and `payload_ref` point to offloaded batches. Error details and additional attributes have their own fields.
- ClickHouse expires rows 30 days after their start time during background maintenance. Per-workspace retention jobs are planned.

Docker Compose applies the migration when it initializes a fresh ClickHouse volume. Run `docker compose up -d clickhouse` to apply the current local user and password settings. On an existing volume without the table, run this command from the project directory in PowerShell. Substitute your local credentials if they differ from the examples. [ClickHouse Docker initialization](https://hub.docker.com/_/clickhouse)

```powershell
Get-Content -Raw packages/clickhouse/migrations/001_spans.sql |
  docker compose exec -T clickhouse clickhouse-client --user traceai --password traceai --multiquery
```

The migration can be applied again without replacing the table or its rows.

### 5.2 Minute Metrics

The [minute metrics migration](../packages/clickhouse/migrations/002_minute_metrics.sql) creates two aggregate tables and a materialized view to feed each one. Each new insert into `traceai.spans` adds partial totals by workspace, workflow, run mode, and UTC start minute. A missing workflow ID stays null for external spans. Both aggregate tables expire rows after 30 days. [ClickHouse incremental materialized views](https://clickhouse.com/docs/concepts/features/materialized-views/incremental-materialized-view)

- `step_metrics_1m` tracks calls, errors, duration, reported tokens, and cost. It groups step and LLM spans separately and keeps the node, provider, and model when present. Use `span_kind = 'step'` for step counts and `span_kind = 'llm'` for model usage. `priced_calls` distinguishes a recorded zero cost from missing pricing.
- `run_metrics_1m` tracks total runs, successes, errors, and duration from run spans. Cancelled workflows count toward the total. Failures and timeouts count as errors.
- Queries use `sum()` for the counters and totals, and `quantilesTDigestMerge(0.5, 0.95, 0.99)` for the stored latency summaries. These functions combine partial results even while ClickHouse is still merging batches. [AggregatingMergeTree](https://clickhouse.com/docs/reference/engines/table-engines/mergetree-family/aggregatingmergetree)

Compose creates the views on a fresh ClickHouse volume. After applying the spans migration on an existing volume, apply the metrics migration from the project directory in PowerShell.

```powershell
Get-Content -Raw packages/clickhouse/migrations/002_minute_metrics.sql |
  docker compose exec -T clickhouse clickhouse-client --user traceai --password traceai --multiquery
```

The migration is safe to reapply. The views begin counting with new inserts. Earlier spans remain available in `traceai.spans`. Duplicate span rows from writer retries also contribute to the totals.

The [node cost migration](../packages/clickhouse/migrations/003_node_cost_metrics.sql) adds a refreshable view and cost table. Each refresh processes six five-day windows and gives ClickHouse a 256 MB threshold for spilling aggregates and sorts to disk. Within each window, it deduplicates priced LLM spans and looks up parents only for traces that need attribution. Parents can be outside the window and must match the call's workspace, mode, workflow, and trace. A later refresh can attribute calls whose parent arrived late. The view atomically replaces the previous snapshot and waits five minutes before refreshing again. It stores hourly and minute totals so ranges with partial hours include the right minutes. [ClickHouse refreshable materialized views](https://clickhouse.com/docs/materialized-view/refreshable-materialized-view)

Apply or reapply the node cost migration to existing volumes before starting an API version that uses the rollup. Run a refresh and wait for it to populate costs for retained spans.

```powershell
Get-Content -Raw packages/clickhouse/migrations/003_node_cost_metrics.sql |
  docker compose exec -T clickhouse clickhouse-client --user traceai --password traceai --multiquery
docker compose exec -T clickhouse clickhouse-client --user traceai --password traceai --query 'SYSTEM REFRESH VIEW traceai.node_cost_metrics_mv'
docker compose exec -T clickhouse clickhouse-client --user traceai --password traceai --query 'SYSTEM WAIT VIEW traceai.node_cost_metrics_mv'
```

The [coarse metrics migration](../packages/clickhouse/migrations/004_coarse_metrics.sql) stores hourly and daily projections inside each minute table. ClickHouse builds them from retained minute rows and updates them during inserts and merges. Each rollup retains the dimensions needed for workflow, node, and model queries, along with partial counts, totals, and mergeable latency states. [ClickHouse projections](https://clickhouse.com/docs/data-modeling/projections)

Compose applies this migration to fresh volumes. Apply it to existing volumes from the project directory to build projections for data already retained in ClickHouse. Fresh minute and node cost tables use a smaller primary-index granule to limit reads at the edges of a time range.

```powershell
Get-Content -Raw packages/clickhouse/migrations/004_coarse_metrics.sql |
  docker compose exec -T clickhouse clickhouse-client --user traceai --password traceai --multiquery
```

### 5.3 Why both PostgreSQL and ClickHouse?

| Concern | PostgreSQL | ClickHouse |
|---------|------------|------------|
| Execution state (needs transactions, row locks) | ✅ | ❌ |
| Small, frequently updated rows | ✅ | ❌ (append-optimized) |
| Millions of immutable spans | Slows down, bloats | ✅ compressed, fast scans |
| Time-series aggregates (p95, cost by day) | Slow at scale | ✅ sub-second |

`step_runs` keeps the **summary** needed for execution and the canvas overlay; ClickHouse keeps the **full detail** (prompts, responses, all attempts, child spans).

---

## 6. Redis Usage

| Purpose | Structure | Key pattern |
|---------|-----------|-------------|
| Step job queue | BullMQ queue | `bull:steps:*` |
| Eval scoring queue | BullMQ queue | `bull:scoring:*` |
| KB ingestion queue | BullMQ queue | `bull:kb-ingest:*` |
| Live run events | Best-effort Pub/Sub after PostgreSQL commits | `run:{runId}` |
| Span buffer | Stream + consumer group `writers` | `spans:stream`, `spans:dlq` |
| Run cancellation flags | String with one-hour TTL. The API sets it after the PostgreSQL commit. | `cancel:{runId}` |
| Workspace concurrency semaphore | Sorted set. Each active step uses its lease ID as a token with a 60-second expiry. | `sem:ws:{workspaceId}` |
| Provider rate limiting | Token bucket (Lua script) | `rl:cred:{credentialId}` |
| API rate limiting | Sliding window | `rl:api:{apiKeyId}`, `rl:hook:{token}` |
| Scheduler leader election | `SET NX PX` lease | `leader:scheduler` |
| Expression/graph cache | Hash with TTL | `graph:{versionId}` |

**Scheduler election:** each acquisition uses `SET ... NX PX 15000` with a fresh token. Redis scripts compare the token before extending or deleting the lease. The scheduler provides an `AbortSignal` for the current term so future jobs can stop on lease loss or shutdown. Replicas share one Redis primary and database for election. [Redis single-instance lock pattern](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/#correct-implementation-with-a-single-instance)

**Persistence:** AOF enabled (`appendfsync everysec`). Losing Redis data is survivable because the reconciler rebuilds queues from PostgreSQL state.

---

## 7. Execution Engine Design

### 7.1 Node Interface

```ts
// packages/nodes/src/types.ts
export interface NodeDefinition<TConfig, TInput, TOutput> {
  type: string;                         // 'ai.llm', 'action.http', ...
  category: 'trigger' | 'ai' | 'logic' | 'action' | 'code' | 'data' | 'output';
  displayName: string;
  configSchema: z.ZodType<TConfig>;     // drives the config form + validation
  outputSchema?: z.ZodType<TOutput>;    // used for autocomplete + validation
  sideEffect: boolean;                  // true → mocked in safe mode
  credentialTypes?: string[];
  defaults: { timeoutMs: number; retry: RetryPolicy };
  execute(ctx: ExecContext<TConfig, TInput>): Promise<NodeResult<TOutput>>;
  mock?(ctx: ExecContext<TConfig, TInput>): Promise<NodeResult<TOutput>>; // safe-mode output
}

export interface ExecContext<TConfig, TInput> {
  runId: string; stepId: string; nodeId: string; iteration: number; attempt: number;
  config: TConfig;                      // expressions already resolved
  input: TInput;                        // upstream data
  useCredential?: CredentialAccessor;   // decrypt in memory for one executor callback
  idempotencyKey: string;               // stable for each run, node, and iteration
  signal: AbortSignal;                  // timeout + cancellation
  tracer: SpanHelper;                   // create child spans (llm/http/tool)
  logger: StepLogger;
  safeMode: boolean;
}

export type NodeResult<T> =
  | { kind: 'success'; output: T; branch?: string | string[] }   // branch for condition/switch
  | { kind: 'wait'; resumeAt?: Date; approvalId?: string }        // delay / approval
  | { kind: 'error'; error: StepError };                          // StepError.retryable decides retry
```

The shared node registry marks HTTP and LLM as side-effect nodes. The worker owns their paired `execute()` and `mock()` handlers. Safe mode selects `mock()` before execution. A side-effect node without a registered pair fails with a configuration error.

### 7.2 Engine Components

| Component | Responsibility |
|-----------|----------------|
| `compiler` | Validate the graph and compute topological order, adjacency, branch handles, merge modes, and `continueOnError` settings. The Redis cache stores this scheduling metadata with the graph. |
| `scheduling` | Shared readiness rules for initial trigger dispatch and worker advancement. |
| `expression` | Safe template resolver for `{{ }}` (JSONPath-like access + a small whitelisted function set: `json`, `upper`, `lower`, `length`, `default`, `now`); **no `eval`** |
| `state-machine` (`packages/db`) | Defines allowed run and step transitions and persists each with one status-guarded `UPDATE ... RETURNING`. The helpers accept the database connection or an existing transaction. |
| `advance` (`apps/worker`) | Locks the run row, saves the step result and branch, and updates child and run status. Returns jobs to dispatch after commit. See `workflow.md` B5. |
| `retry` | Calculates capped exponential backoff and honors `Retry-After`. The worker saves the next attempt and due time in PostgreSQL before publishing a delayed BullMQ job. See `workflow.md` B6. |
| `dispatcher` | Enqueues ready steps after commit. Workers check workspace capacity at claim time. Provider rate limits are planned. |
| `reconciler` (`apps/scheduler`) | Runs every 30 seconds under the Redis leader lease. Repairs lost jobs and expired leases, resumes due Delay rows, closes expired running steps on cancelled runs, and cancels open steps when a run times out. |
| Alert evaluator (`apps/scheduler`) | Runs every 60 seconds under the same lease. Reads production metrics from ClickHouse and commits rule state and event changes together in PostgreSQL. |
| Slack alerts (`apps/worker`) | Polls durable Slack deliveries in PostgreSQL. Claims each delivery before posting and records its result. The worker decrypts the Slack credential in memory. |
| Durable Delay | The executor returns `status: 'waiting'` with a wake-up time. The worker saves it in `step_runs.resume_at`, clears the lease, and dispatches a separate resume job after commit. The due resume returns the saved input and advances the same attempt. |
| Run cancellation | The API records cancellation and closes unclaimed steps in one PostgreSQL transaction. Running workers poll the Redis flag and pass an abort signal to their executors. The worker checks the run status under lock before finalizing the step or scheduling downstream work. |
| Per-run deadline | The worker and reconciler share a PostgreSQL check against `created_at + max_duration_ms`. The worker checks at claim and completion and uses the remaining budget to signal active executors. When the deadline is reached, one transaction records `timed_out` and cancels open steps. |
| Step idempotency | The engine generates `runId:encodedNodeId:iteration` and uses a SHA-256 digest for keys longer than 255 characters. The worker passes the key in `ExecContext`. HTTP uses it for write requests unless a custom key is configured. |
| `payloads` | Offloads outputs > 256 KB to S3; transparent load on read |

### 7.3 Concurrency & Correctness

- **Per-run serialization:** Worker claims and `advance()` take `SELECT ... FOR UPDATE` on the run row before updating step rows. This prevents duplicate scheduling and prevents a claim from racing with run closure.
- **Per-workspace concurrency:** All workers use the same `WORKSPACE_STEP_CONCURRENCY` value (default 20). An atomic Redis script removes expired tokens and admits a step only if its workspace has capacity. If Redis cannot confirm a permit or the workspace is full, the worker rolls back the claim and delays the same BullMQ job. Workers renew the permit with the step lease and release it after execution. [Redis EVAL](https://redis.io/docs/latest/commands/eval/)
- **Claiming:** a status- and attempt-guarded update sets the row to `running`, gives it a fresh `lease_id`, and sets `lease_expires_at` 60 seconds ahead using the PostgreSQL clock.
- **Leases:** workers extend matching unexpired leases every 20 seconds. The same ownership check protects input and completion writes. The reconciler clears expired leases before re-enqueuing the same attempt.
- **Job IDs:** `runId:nodeId:iteration:attempt` — BullMQ deduplicates identical job IDs, so a double-enqueue is harmless.
- **Retry claims:** PostgreSQL checks the attempt number on claims and completions. A retry also needs a due `retry_at` value before the worker can claim it.
- **Outbox-style enqueue:** state is committed first, then jobs are enqueued; the reconciler covers the gap if the process dies in between.
- **Worker concurrency:** each worker process runs N concurrent jobs (default 20; I/O-bound LLM calls); CPU-heavy code nodes run in isolates with their own limits.

### 7.4 LLM Adapter (`packages/llm`)

`@traceai/llm` exports the shared provider contract. A provider accepts the same request and cancellation options for both chat and streaming.

```ts
interface LLMProvider {
  readonly id: LLMProviderId;
  chat(request: ChatRequest, options: ChatOptions): Promise<ChatResponse>;
  stream?(request: ChatRequest, options: ChatOptions): AsyncIterable<ChatChunk>;
}
```

- `ChatRequest` carries the model, role-based messages, generation settings, tool definitions, and an optional text, JSON, or JSON Schema response format. `ChatOptions` carries an `AbortSignal` and an optional API key.
- `ChatResponse` returns text, any tool calls, the response model when available, input and output token counts, a normalized finish reason, and the raw provider response. `usageReported` tells callers whether the counts came from the provider. A stream can emit text, indexed tool-call fragments, and a final finish chunk.
- `MockProvider` implements chat and streaming locally for load tests, chaos tests, and CI. For example, `new MockProvider({ latencyMs: 200, errorRate: 0.05 })` waits 200 ms per call and gives each call a 5% chance of throwing a retryable `MockProviderError`. Both settings default to zero. The request signal cancels the delay.
- Successful mock replies echo the latest user message with a fixed prefix. JSON and JSON Schema requests use the same `{ text }` fixture regardless of the schema. Token counts are whitespace-delimited estimates, and `maxTokens` can truncate the output. A successful stream emits one text chunk and one finish chunk.
- `OpenAIProvider` implements non-streaming chat through Node's `fetch`. The caller supplies the model, API key, and cancel signal for each request. The adapter maps function tools and tool history, adds a JSON instruction in JSON mode, and requests strict schemas in JSON Schema mode. It normalizes the first completion, using refusal text when content is absent and zero token counts when usage is missing. [OpenAI Chat Completions API](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
- OpenAI transport failures and HTTP 408, 425, 429, and 5xx errors are marked retryable for the caller. HTTP errors expose the status and any `Retry-After` header. The adapter sends one request per call so retry policy can stay in the execution engine.

### 7.5 Sandbox

**JavaScript executor (task 81)** runs each attempt in a fresh `isolated-vm` isolate inside a short-lived worker child process. The worker starts the child with `--no-node-snapshot` and an empty environment. Guest code receives JSON input and a bounded `console.log`. It has no access to Node APIs, network, filesystem, or host objects. [isolated-vm requirements and security guidance](https://github.com/laverdet/isolated-vm#requirements)

- The isolate uses a 64 MiB memory budget. V8 can briefly exceed this budget before termination. [isolated-vm memory limit](https://github.com/laverdet/isolated-vm#class-isolate-transferable)
- Evaluation is limited to five seconds. The worker terminates the child on cancellation or at the earlier of the node deadline and the ten-second wall-clock cap, which includes process startup. [Node.js child processes](https://nodejs.org/api/child_process.html#child_processexecfilefile-args-options-callback)
- Source, JSON input, and synchronous JSON output each have a 1 MiB UTF-8 limit. Up to 20 log lines are returned, with up to eight arguments per line and 200 characters per primitive value.

**Python *(P2)*:**
- A warm pool of gVisor (`runsc`) containers with no network, a read-only root filesystem, tmpfs scratch space, CPU and memory cgroup limits.
- Code and input are sent over a local socket; the container is recycled after each run.

### 7.6 HTTP Node Safety (SSRF)

The HTTP executor checks literal addresses before opening a request. For hostnames, its connection-time DNS lookup checks every returned address and its address family. A mixed answer containing a blocked address fails the request even if another answer is public. The connector receives only checked addresses and keeps the URL hostname for HTTP Host and TLS. [Node DNS lookup](https://nodejs.org/api/dns.html#dnslookuphostname-options-callback)

The guard rejects private, loopback, link-local, and IANA special-purpose ranges, scoped IPv6 addresses, and cloud platform metadata addresses. Public IPv6 must be within the globally allocated unicast range. The executor rejects URL credentials and caller-supplied connection headers, reports redirects as errors, and caps response bodies at 10 MiB. [IANA IPv4 special-purpose registry](https://www.iana.org/assignments/iana-ipv4-special-registry), [IANA IPv6 address space](https://www.iana.org/assignments/ipv6-address-space), [Azure platform address](https://learn.microsoft.com/en-us/azure/virtual-network/what-is-ip-address-168-63-129-16)

- Resolve DNS first, then block private (10/8, 172.16/12, 192.168/16), loopback, link-local (169.254/16, including the cloud metadata endpoint), and IPv6 equivalents.
- Re-check the resolved IP at connect time (defends against DNS rebinding).
- Limits: max response size (10 MB), max redirects (5), timeout.

---

## 8. Observability Design

The API, scheduler, and worker start the OpenTelemetry Node SDK when they have an OTLP endpoint. Each SDK batches finished spans in a bounded queue and sends them over HTTP with protobuf encoding. Exports happen in the background with a three-second timeout per batch. On shutdown the services finish their work and ask the SDK to flush its queue.

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to a base URL or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to the full trace URL. Service names default to `traceai-api`, `traceai-scheduler`, and `traceai-worker`, with `OTEL_SERVICE_NAME` as an optional override. `INGEST_INTERNAL_TOKEN`, when set, is sent as an Authorization bearer token. Leave the endpoints blank or set `OTEL_SDK_DISABLED=true` to keep export off. [OpenTelemetry OTLP exporter configuration](https://opentelemetry.io/docs/specs/otel/protocol/exporter/)

### 8.1 Span Model

```
workflow.run              (root; attributes: run_id, workflow_id, version_id, status)
├── workflow.step         (node_id, iteration, attempt, resumed, step.status)
│   └── gen_ai.chat       (gen_ai.operation.name, gen_ai.provider.name)
├── workflow.step
│   └── http.client       (http.request.method, http.response.status_code)
└── workflow.step         (later attempt or resumed execution)
```

`workflow.run` covers the time from run creation to completion. The service that commits the terminal status records the root span after the commit, including for trigger-only runs and scheduler timeouts. The run UUID determines its trace ID and root span ID, so workers can attach a `workflow.step` span after each successful claim, including retries or resumes on another worker. With matching parent-based sampling settings, the same trace ID keeps the sampling decision consistent across services. A receiver can see step spans before the run completes and its root span arrives.

Worker spans wrap GenAI calls and actual outbound HTTP requests under the active step. `gen_ai.chat` records the provider, operation, and `gen_ai.request.model`. A completed call adds `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, and the array `gen_ai.response.finish_reasons` when the values are available. The mock provider reports estimated counts. Failed LLM calls record a fixed error summary and a valid HTTP status when available. `http.client` records the HTTP method and response status when available. URLs, HTTP headers and payloads, credentials, and raw exceptions stay out of span attributes. [OpenTelemetry HTTP span conventions](https://opentelemetry.io/docs/specs/semconv/http/http-spans/) [OpenTelemetry GenAI spans](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/gen-ai-spans.md)

The worker records resolved LLM prompts and response text only when `TRACE_CAPTURE_LLM_CONTENT=true`. It uses `gen_ai.input.messages` and `gen_ai.output.messages`, and omits content containing the active provider credential. Ingest applies its configured masks before storing the batch. Use a trusted ingest endpoint when enabling content capture. [OpenTelemetry content capture](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/gen-ai-spans.md#capturing-instructions-inputs-and-outputs)

PostgreSQL stores the trace ID generated from each run UUID, including rows created before tracing was added. The worker saves the latest recorded `workflow.step` span ID while it still owns the step's lease. The ID can change on a retry or resume. Steps with no recorded worker span have a null span ID. The workspace-scoped run and step detail responses expose these IDs as `run.traceId` and `step.spanId` for future trace links. A stored ID does not guarantee that the collector received the span.

Run mode, trigger type, and node type are planned metadata. Agent tool spans will cover calls made during later agent iterations.

### 8.2 Ingest Service

- **Endpoint:** `apps/ingest` serves `POST /v1/traces` on port 4318 by default. It accepts OTLP/HTTP protobuf and JSON, including gzip, and uses the request format for OTLP responses. [OTLP/HTTP specification](https://opentelemetry.io/docs/specs/otlp/#otlphttp)
- **Auth:** a bearer token must match `INGEST_INTERNAL_TOKEN` or a workspace API key stored in PostgreSQL. The API and ingest share the same hashed-key lookup.
- **Validation:** ingest checks the trace batch shape, span IDs, timestamps, and known fields. The default 4 MiB body limit applies before and after decompression and is configurable through `INGEST_BODY_LIMIT_BYTES`. The protobuf definitions in `apps/ingest/proto` come from [OpenTelemetry Proto v1.7.0](https://github.com/open-telemetry/opentelemetry-proto/tree/v1.7.0).
- **Redaction:** After validation, ingest masks common email addresses, phone numbers, and 13–19-digit card-like numbers in trace text with `[REDACTED]`. It covers span and event names, status messages, scope text, and attribute keys and strings, including nested lists, resources, and links. IDs, timestamps, numeric values, and opaque bytes keep their original values. Colliding masked attribute keys get a numbered suffix.
- **Configuration:** `INGEST_REDACTION_RULES` is an optional service-wide JSON object. The `email`, `phone`, and `card` flags default to `true`. `patterns` adds up to 16 RE2 patterns of up to 256 characters each. Invalid settings stop ingest at startup. [RE2JS syntax](https://github.com/le0pard/re2js)
- **Cost (O-08):** After redaction, ingest adds `traceai.cost.usd` to a priced GenAI span. It uses the exact provider and response model, or the requested model if the response model is absent. The most recent `model_pricing` row effective on the span's UTC start date supplies separate USD rates per million input and output tokens. The estimate uses both token counts at standard rates. If a rate or valid usage is missing, the span has no cost estimate.
- **Pricing catalog:** Migration `0017_model_pricing` starts the catalog with zero-cost `mock-1` and standard GPT-4o mini rates effective December 11, 2026. Add a row with a new effective date when a rate changes. Ingest refreshes the catalog at most once per minute and keeps the last successful copy if PostgreSQL is temporarily unavailable. [OpenAI model pricing](https://developers.openai.com/api/docs/models/gpt-4o-mini)
- **Buffer:** After validation, redaction, and pricing, ingest writes one `XADD` entry per nonempty OTLP batch to `spans:stream` before returning success. Each entry has `source` and, for workspace API keys, the verified `workspace_id`. The batch is OTLP JSON in `payload` up to 32 KiB. Larger batches are saved to S3 or MinIO, and the entry carries `payload_ref` and `payload_bucket`. Internal batches carry `source=internal` for the writer to resolve from trusted run records.
- **Backpressure:** Redis checks the stream length and appends in one atomic operation. A full stream returns OTLP HTTP 429 and `Retry-After: 5`, with no eviction. Redis or object-storage failures return HTTP 503. The limit defaults to 10,000 batches through `SPAN_STREAM_MAX_LENGTH`. The inline byte limit is `SPAN_PAYLOAD_OFFLOAD_BYTES`. [OTLP/HTTP throttling](https://opentelemetry.io/docs/specs/otlp/#otlphttp-throttling)
- **Object storage:** Set `S3_BUCKET` and `S3_REGION` for a provisioned S3 bucket. Optional `S3_ENDPOINT`, `S3_ACCESS_KEY` and `S3_SECRET_KEY` support compatible endpoints with explicit credentials. With no S3 settings, ingest uses the Compose MinIO settings and creates `traceai-traces` on the first large write. The Compose AIStor image requires a license to serve S3 requests. Uploads use a stable content hash scoped to the authenticated source. A batch can leave an unused object if its upload succeeds just before Redis fills or becomes unavailable. [AIStor licensing](https://docs.min.io/aistor/operations/licenses/#no-license-installed)

### 8.3 Trace Writer

- The `writers` consumer group reads new batches with `XREADGROUP` and reclaims entries idle for at least 60 seconds with `XAUTOCLAIM`. It reads inline JSON or fetches the original batch from S3 or MinIO. [Redis pending-entry recovery](https://redis.io/docs/latest/commands/xautoclaim/)
- Workspace API keys set the workspace through trusted Redis metadata. Internal workflow traces use the run UUID in the trace ID to look up the workspace, workflow, and version in PostgreSQL. The writer stores searchable fields and keeps the bucket and object key for offloaded details.
- The writer sends up to 10,000 span rows per synchronous HTTP `JSONEachRow` insert and flushes after a one-second collection window. It also flushes when the next row would bring the request above 8 MiB. One large Redis entry can span several inserts. [ClickHouse HTTP interface](https://clickhouse.com/docs/interfaces/http)
- After all rows for an entry are inserted, Redis acknowledges and removes the entry together to free queue capacity. Redis counts load and insert failures across restarts. On the fifth failure, it saves the original entry and failure stage in `spans:dlq` and removes the entry from the source stream.
- Delivery is at least once. A retry can duplicate rows if some inserts for an entry succeed before another fails, or if the writer stops between the ClickHouse commit and Redis acknowledgement. Stream lag, batch size, insert latency, and dead-letter counts are planned metrics.

### 8.4 Query Patterns

| UI feature | Query |
|------------|-------|
| Trace viewer | `SELECT ... FROM spans WHERE workspace_id=? AND trace_id=? ORDER BY start_time` (bloom-filter index on trace_id) |
| Runs explorer | PostgreSQL `workflow_runs` for run records and durations. ClickHouse `spans` supplies recorded LLM costs. |
| Dashboards | `run_metrics_1m` / `step_metrics_1m` aggregates with `quantilesTDigestMerge` |
| Alerts | Same aggregates over the rule's window |
| Top expensive nodes | `SELECT node_id, sum(cost_usd) ... GROUP BY node_id ORDER BY 2 DESC LIMIT 5` |

---

## 9. API Design

### 9.1 REST Endpoints (v1)

**Auth & workspaces**
```
POST   /api/v1/auth/signup | /login | /logout | /refresh
GET    /api/v1/me
GET    /api/v1/workspaces
POST   /api/v1/workspaces
GET    /api/v1/workspaces/:ws/members
POST   /api/v1/workspaces/:ws/members        (invite)
PATCH  /api/v1/workspaces/:ws/members/:userId (role)
GET    /api/v1/workspaces/:ws/audit-logs?limit=&before= (workspace owners)
```

**Credentials & API keys**
```
GET    /api/v1/workspaces/:ws/credentials      (metadata only — never values)
POST   /api/v1/workspaces/:ws/credentials
GET    /api/v1/credentials/:id                (metadata only)
PATCH  /api/v1/credentials/:id
DELETE /api/v1/credentials/:id
POST   /api/v1/workspaces/:ws/api-keys          (returns the key once)
GET    /api/v1/workspaces/:ws/api-keys          (metadata only)
DELETE /api/v1/api-keys/:id
```

**Workflows & versions**
```
GET    /api/v1/workspaces/:ws/workflows
POST   /api/v1/workspaces/:ws/workflows
GET    /api/v1/workflows/:id
PATCH  /api/v1/workflows/:id                    (name, draft_graph — autosave)
DELETE /api/v1/workflows/:id
POST   /api/v1/workflows/:id/validate
POST   /api/v1/workflows/:id/publish             { draftGraph? } → 201 { versionId, version, nextFireAt? }
GET    /api/v1/workflows/:id/versions            → 200 { versions: [{ id, version, createdAt }] }
GET    /api/v1/versions/:versionId
GET    /api/v1/versions/:a/diff/:b               → 200 { from, to, nodes, edges }
POST   /api/v1/versions/:versionId/restore       → 200 { id, draftGraph, updatedAt }
GET    /api/v1/nodes                              (node catalog: types + schemas)
```

**Triggers & runs**
```
POST   /api/v1/workflows/:id/triggers            { type: "webhook" } → 201 { webhookPath }
PATCH  /api/v1/triggers/:id                       (planned trigger settings)
POST   /api/v1/workflows/:id/runs                 { input, versionId, maxDurationMs? } → 202 { runId }
POST   /api/v1/workflows/:id/test-runs            { input, draftGraph }        → 202 { runId }
GET    /api/v1/workspaces/:ws/runs                ?workflowId&status&from&to&minCost&maxCost&minDurationMs&maxDurationMs&q&cursor
GET    /api/v1/runs/:runId                         (run status and step outputs)
GET    /api/v1/runs/:runId/steps/:stepId           (input, output, error)
POST   /api/v1/runs/:runId/cancel
POST   /api/v1/runs/:runId/rerun                   { versionId? } → 202 { runId }
POST   /hooks/:webhookToken                       JSON body → 202 { runId }
POST   /api/v1/approvals/:token                    { decision: 'approve'|'reject', comment }
```

Publishing requires an owner or member. The API compiles the submitted canvas or, when omitted, the saved draft. It also checks that any OpenAI credential selected by an OpenAI node belongs to the workflow's workspace and has the OpenAI type. The API reads credential IDs only. The workflow row lock serializes version numbering. The new numbered version and schedule updates commit together. Draft saves remain separate, and existing runs keep their version IDs.

Version history and restore use the same workspace access rule. History returns numbered versions in descending order and includes only their metadata. Restore copies the selected graph into `workflows.draft_graph` and returns the saved draft for the editor to load. If an older version has no usable editor graph, the API returns `422` and keeps the current draft. Restore leaves published versions, run pins, and trigger settings intact. The editor finishes an active autosave before restore, then treats the returned graph as saved.

Version comparison uses the same workspace access rule and requires two numbered versions of one workflow. `from` and `to` contain the version ID and number. Each of `nodes` and `edges` has `added`, `removed`, and `changed` arrays. Additions and removals return full records. Changed records return `{ id, before, after }`, including any changed configuration. Records match by ID. Top-level node and edge order and JSON object key order are ignored. Arrays inside a record still compare in order. Reversing the IDs reverses the comparison. An invalid ID returns `400`, an unavailable pair returns `404`, and an unreadable graph or duplicate entry ID returns `422`.

The test-run endpoint requires a signed-in owner or member. The API validates the submitted draft and stores it as a `workflow_versions` row with a null `version`. The snapshot, run, and initial steps commit together. Ready steps go to BullMQ after commit, just as they do for published runs. The snapshot stays with the run for debugging. Version numbering, production run creation, and webhook delivery consider numbered versions only. A test run leaves trigger settings alone and uses the workflow's configured executors.

The rerun endpoint requires a user access token and owner or member access to the source run's workspace. It reuses the stored input, original time limit, and pinned version, including a saved test snapshot. An explicit `versionId` must identify a published version of the same workflow. A source run without a usable saved version needs that override. The selected graph supplies the trigger. Each accepted call creates a new run, trace, and initial steps, and starts a fresh time budget. Ready steps are dispatched after PostgreSQL commits, and the scheduler can recover queued steps if dispatch fails.

**Observability**
```
GET    /api/v1/runs/:runId/trace                   (run trace and span summaries)
GET    /api/v1/runs/:runId/trace/spans/:spanId      (one span's metadata and stored content)
GET    /api/v1/workspaces/:ws/metrics              ?from&to&metric&groupBy&workflowId&mode
GET    /api/v1/workspaces/:workspaceId/alert-rules
POST   /api/v1/workspaces/:workspaceId/alert-rules
GET    /api/v1/alert-rules/:ruleId
PATCH  /api/v1/alert-rules/:ruleId
DELETE /api/v1/alert-rules/:ruleId
GET    /api/v1/workspaces/:workspaceId/alert-events  ?ruleId&limit&offset
POST   /v1/traces                                   (ingest service — OTLP)
```

Workspace owners can create, edit, and delete alert rules. Owners and members can read rules and event history. A rule applies to the whole workspace with a null `workflowId`, or to one workflow in the same workspace. The API accepts the operators `>`, `>=`, `<`, `<=`, and `=`, and windows from 1 to 43,200 minutes. Use a fraction for an error rate threshold, for example `0.10` for 10%. Responses return `threshold` and event `value` as decimal strings.

New rules default to enabled with state `ok`, zero cooldown, and an empty channel list. A channel can specify email recipients or a Slack or webhook credential ID of the matching type in the workspace. Rules store credential IDs. The credential store holds the encrypted secret. The scheduler owns rule state and event writes. The API returns `lastEvaluatedAt`, the end of the latest processed metrics window, once the scheduler has evaluated the rule. Deleting a rule also deletes its events. The event list returns newest first with up to 50 events by default. Use `ruleId` to filter by rule and `limit` and `offset` to page through the history.

The scheduler creates one durable Slack delivery per event and configured Slack credential in the same transaction as the event. The worker verifies the rule and credential workspace, posts outside the database transaction, and acknowledges the claim in PostgreSQL. The event's `notified` field records the channel type, credential ID, delivered status, and timestamp. It contains no webhook URL. See [Slack delivery](./workflow.md#b13-alert-evaluation-flow).

The runs list requires a signed-in workspace owner or member. It returns up to 50 matching runs newest first, plus `nextCursor`, `hasMore`, and `costsAvailable`. Start without a cursor. Pass the returned `nextCursor` as `cursor` with the same workspace and filters to load the next page. A null cursor marks the end. Invalid cursors and cursors from other filters or workspaces return `400` to authorized callers.

PostgreSQL resumes after the last visible run by creation time and run ID. The cursor preserves microseconds, and the ID breaks ties for runs created at the same time. The date range includes `from` and excludes `to`. Finished-run duration uses the start time or falls back to the creation time. Cost and duration bounds are inclusive. [PostgreSQL row comparisons](https://www.postgresql.org/docs/17/functions-comparisons.html#ROW-WISE-COMPARISON)

ClickHouse sums priced LLM spans once per span ID and run. A zero estimate is valid, and a run without priced spans has a null cost. Cost filters use the matching run IDs before PostgreSQL limits the results. If ClickHouse cannot read costs, the API returns the run list with unavailable costs, or returns `503` when a cost filter is active.

The optional `q` filter accepts 1–200 characters after trimming. ClickHouse finds runs in the authorized workspace with an errored span whose stored message includes the exact phrase, ignoring case. Search combines with the other filters before pagination and returns `503` if ClickHouse cannot complete the search. Worker spans record fixed failure summaries and valid HTTP status codes. Older spans with no message and spans past the retention period cannot match. [ClickHouse case-insensitive string search](https://clickhouse.com/docs/reference/functions/regular-functions/string-search-functions#positioncaseinsensitiveutf8)

The run trace endpoint requires a signed-in workspace owner or member. PostgreSQL checks membership and resolves the run's workspace, workflow, and trace IDs. ClickHouse uses those IDs and the run ID to return `{ runId, traceId, spans }` with `Cache-Control: no-store`. Each span has `spanId`, `parentSpanId`, `name`, `kind`, `status`, `startTime`, `endTime`, `durationMs`, `attempt`, `nodeId`, and `nodeType`. Parent and node fields can be null. Times are UTC ISO 8601 strings with microseconds. The query returns each span ID once, ordered by start time and span ID. [ClickHouse LIMIT BY](https://clickhouse.com/docs/reference/statements/select/limit-by)

The trace list returns summary fields for the viewer. A run with no retained spans returns `200` with an empty array. An invalid run ID returns `400`. A missing or inaccessible run returns `404`. A failed ClickHouse read returns `503`.

The run page loads trace summaries after it opens the run. The waterfall uses the earliest span start and latest end as its shared time range, with microseconds preserved for spacing. The tree uses `parentSpanId`. Spans with a missing parent appear at the top level until that parent is available. Both views use the same response. **Refresh trace** fetches it again while the run status and node inspector keep using their existing data sources.

The canvas and trace viewer use the saved step span ID to link the node inspector to the exact recorded step span. When an older snapshot lacks that ID, the viewer links by node and attempt only if the match is unique. A span with no node of its own follows its parent chain to the nearest linked step. Selecting a span highlights its node, and **View node** centers and focuses it in the canvas. Run-level spans and spans with no matching canvas node have no canvas link. [React Flow viewport controls](https://reactflow.dev/api-reference/types/react-flow-instance#viewport)

Selecting a span fetches `{ span }` from the detail endpoint. It checks the same workspace membership and filters ClickHouse by workspace, workflow, run, trace, and span IDs. The result adds provider, model, input and output token counts, estimated USD cost, error, and stored input and output. Token counts are decimal strings so large counts stay exact. Missing values are null and a zero cost remains zero.

For offloaded content, the API sends a private request to ingest with `INGEST_INTERNAL_TOKEN`. Configure `INGEST_INTERNAL_URL` when ingest runs on another host. It defaults to localhost using `INGEST_PORT`. Ingest verifies the stored batch key and returns only the selected span's redacted input and output. Storage references stay server-side. If the batch cannot be read, the API returns the span metadata with `contentUnavailable: true`, and the viewer offers a retry.

Workspace metrics require a signed-in workspace owner or member. The API binds the authorized workspace ID and filter values as ClickHouse query parameters. The API uses the existing `CLICKHOUSE_URL` (or host and HTTP port), user, and password settings. Its ClickHouse user needs read access to the two [minute rollup tables](#52-minute-metrics) and `node_cost_metrics`. [ClickHouse query parameters](https://clickhouse.com/docs/reference/syntax#defining-and-using-query-parameters)

- `from` and `to` are required ISO 8601 timestamps with a UTC offset. The range must be ordered and at most 30 days. It includes buckets that start at or after `from` and before `to`. An optional `workflowId` limits the results to one workflow.
- `metric` defaults to `runs`. Run metrics are `runs`, `failed_runs`, and `success_rate`. Step metrics are `step_calls` and `step_errors`. LLM metrics are `llm_calls`, `input_tokens`, `output_tokens`, and `cost_usd`.
- For latency, request `p50`, `p95`, or `p99` for runs. Use the `step_` or `llm_` prefix for step or LLM latency, such as `metric=step_p95&groupBy=node`. ClickHouse merges the stored duration states across all matching minutes in each group. The result is an estimated percentile in milliseconds. [ClickHouse t-digest quantiles](https://clickhouse.com/docs/reference/functions/aggregate-functions/quantileTDigest)
- `groupBy` accepts `minute`, `hour`, `day` (default), or `workflow`. Step metrics also support `node`, and LLM metrics support `model`, which groups by provider and model. Node rankings use `workflow_node`. `mode` defaults to `production` and also accepts `test` and `external`.
- The response echoes the filters with UTC timestamps and returns sorted `points` with `key` and `value`. Model points also include `provider`. A group with missing workflow, model, or node information can have a null key. Success rate is a fraction from 0 to 1. Cost is null when the group has no priced calls. Integers beyond JavaScript's safe range are returned as decimal strings. A query with no matching rows returns an empty list.
- Invalid requests return `400`, invalid user tokens return `401`, inaccessible workspaces return `404`, and a ClickHouse read failure returns `503`.

The web dashboard at `/dashboard` uses the existing workspace metrics API. Its shared filters select the workspace, workflow, run mode, and a rolling range of 24 hours, 7 days, or 30 days. The 24-hour view uses hourly buckets. The longer ranges use daily buckets. The estimated cost chart also supports workflow and model grouping. Recharts draws each chart, and a data table shows the values behind it. Each chart handles loading and retry separately. Gaps in success rate, latency, or estimated cost stay empty when those values are unavailable. [Recharts responsive charts](https://recharts.github.io/en-US/api/ResponsiveContainer/)

The Dashboard's node rankings request `groupBy=workflow_node` with `step_errors`, `step_p95`, or `cost_usd`. The API groups by workflow and node ID, returns `workflowId` alongside the node ID in `key`, and returns up to ten points per metric in descending order. Failed steps and p95 latency use the step rollups. Cost ranks sum the latest node cost snapshot. That snapshot includes recorded zero estimates and omits calls with missing prices or unresolved node IDs.

The Dashboard requests eight chart metrics first when the rankings are well below the viewport. The three ranking requests start when the user approaches that section and use the current filters. Chart data tables mount when opened and use the chart's existing results.

Dashboard queries use one ClickHouse processing thread each because the panels request metrics in parallel. For ranges of at least seven days, matching run summaries, matching token and cost totals, and the two step rankings can each share a read. Run latency percentiles also share a read for shorter ranges. Each shared read ends when the query finishes. Long ranges use daily projections for complete days, hourly projections for the remaining complete hours, and minute rows for at most two partial hours. Requests grouped by hour skip the daily projections. Requests grouped by minute keep minute resolution. Counters are summed and latency states are merged across buckets. Node cost rankings use separate range reads for the complete hours and partial-hour totals in the cost snapshot. The API performs these reads without `FINAL`. See the [30-day Dashboard benchmark](./workflow.md#30-day-dashboard-benchmark).

**Debug & improve**
```
POST   /api/v1/steps/:stepId/replay                { configOverrides, safeMode }
POST   /api/v1/runs/:runId/apply-to-draft          Apply saved configuration from a successful replay
POST   /api/v1/runs/:runId/replay-from/:nodeId     { configOverrides, safeMode, stepId? }
GET    /api/v1/runs/compare?a=&b=
GET    /api/v1/workspaces/:ws/datasets  |  POST
GET    /api/v1/datasets/:id  |  PATCH  |  DELETE
GET    /api/v1/datasets/:id/items  |  POST
GET    /api/v1/datasets/:id/items/:itemId  |  PATCH  |  DELETE
POST   /api/v1/datasets/:id/items/import            { items: [{ input, expectedOutput?, tags? }] }
POST   /api/v1/datasets/:id/items/from-runs         { runIds | stepIds, markExpected }
POST   /api/v1/datasets/:id/evals                   { target: { versionId, nodeId? }, scorers?, concurrency? }
GET    /api/v1/datasets/:id/evals                   (recent evaluations, paginated)
GET    /api/v1/evals/:evalRunId                     (report summary + paginated results)
GET    /api/v1/evals/:evalRunId/items/:datasetItemId (saved input, expected output, and output)
GET    /api/v1/evals/compare?a=&b=                   (baseline, candidate, and paginated item changes)
GET    /api/v1/workflows/:id/publish-gate            (saved settings or null)
PUT    /api/v1/workflows/:id/publish-gate            (create or replace settings)
DELETE /api/v1/workflows/:id/publish-gate            (clear settings)
```

Step replay requires a signed-in workspace owner or member. The request body and both fields are optional. `configOverrides` replaces top-level fields of the saved node config. `safeMode` defaults to `true` and requires an explicit `false` to enable the real executor. A succeeded or failed step must belong to a run with a saved workflow version. The endpoint returns `202 { runId }` after saving a new run and one queued step. Use `GET /api/v1/runs/:runId` to read its status and step output. It reports `mode: "replay"`.

PostgreSQL stores the replay options and the source step ID in `workflow_runs.replay`. The new step row stores the original step input, and the run stays pinned to the original workflow version. Queue recovery uses the usual step job fields because the worker reads the replay options from PostgreSQL. Replays have their own trace and metrics mode.

The run API returns `replaySource` for replays with a source step in the same workflow. It gives the replay page the original run, step, and node IDs. The page reads the original output through the scoped step details API and uses live run snapshots for the replay output.

For a successful replay with saved overrides, `replaySource.canApplyToDraft` enables the draft action. The apply endpoint requires a signed-in workspace owner or member. It locks the current workflow draft, checks the node ID and type against the replay's pinned version, and merges only the saved configuration fields. It returns the workflow ID, node ID, and draft update time. Missing or incompatible draft nodes return `409`.

The worker saves the resolved input and its capture flag together. This lets the replay API accept a saved JSON `null` and return `422` when a step has no saved input. Older rows with an unknown capture status keep their previous replay behavior.

Dataset and item CRUD require a signed-in workspace owner or member. A dataset can reference a workflow in the same workspace. Its list and item list accept `limit` and `offset`, default to 50 rows, and return `nextOffset` when another page is available. Deleting a dataset also deletes its items.

An item requires JSON `input` and accepts optional `expectedOutput` and `tags`. The response fields `hasActualOutput` and `hasExpectedOutput` distinguish saved JSON `null` values from missing outputs. Send `clearExpectedOutput: true` in a PATCH to clear the expectation.

The Datasets page parses CSV and JSON files in the browser. The user maps fields and previews the resulting items before sending them as JSON to `POST /api/v1/datasets/:id/items/import`. The API validates the same fields as manual item creation, checks workspace access, and inserts the entire batch together. It accepts 1 to 500 items and a request body up to 1 MiB. Success returns `201 { imported }`. Import and manual edit accept input, expectation, and tags. The recorded output and source references are managed by the run import flow.

`POST /api/v1/datasets/:id/items/from-runs` copies up to 100 run IDs or step IDs from the dataset's workspace. Repeated IDs in a request are copied once. Runs must be finished. Steps must have succeeded or failed and have saved inputs. Older steps with an unknown capture flag follow the replay compatibility rule. The API saves the input, any actual output, and the source run ID and step ID when applicable. Set `markExpected: true` to copy each actual output into its expectation as well. The request returns `201 { items }`. If any source is inaccessible or unavailable, or an output is missing when requested as an expectation, the whole request fails.

For a successful run without a saved run output, the API uses the latest results from the executed endpoints of the run's saved graph. It stores a single endpoint output directly and groups multiple endpoint outputs by node ID. With no readable graph, it uses a completed step with an output, preferring higher iterations and later finish times. A failed, cancelled, or timed-out run can be saved with just its input if it has no run output.

Migration `0025_eval_runs_results` adds storage for evaluations. An eval run ties a dataset to a workflow version in the same workspace, with an optional node ID for a node target. It defaults to `queued`, manual triggering, and concurrency `1`. It can hold scorer settings, an aggregate, and execution timestamps.

An eval result belongs to one item in the eval's dataset. The database allows one result per item per eval and one result per linked workflow run. Deleting a dataset removes its evals and results. Deleting an item or an eval removes its result rows. Deleting a linked workflow run clears the link and keeps the result.

Starting an evaluation requires workspace membership, a published version in the dataset's workspace, and at least one dataset item. `POST` returns `202 { evalRun, itemCount }` after saving the eval and its item snapshots together. It copies each item's input and optional expectation. Concurrency is the number of workflow runs the eval can have active at once and accepts 1 to 20. Omitting `nodeId` runs the whole version. Providing a node ID evaluates that node directly with each item as input. The API validates scorer settings before saving the eval and returns `400` with the scorer position when a configuration is invalid.

The engine prepares reusable checks for `exact`, `contains`, `regex`, `json_schema`, and `numeric`. Each check returns a binary score, a pass flag, and a short reason for failure. The scheduler checks the completed output against the saved expectation, preserving JSON `null` as a value. Regex and schema patterns use RE2JS, and the schema scorer uses Ajv for inline Draft 7 rules. Invalid scorer settings saved by an older API produce a failed score with a reason, while the remaining checks still run.

The `llm_judge` scorer accepts a model, rubric, and optional pass threshold. The scheduler claims a completed item in PostgreSQL before making an OpenAI request outside the transaction. The item's evaluation slot stays occupied until the scores are saved. The judge requests a structured score and reason and validates the response before saving it. Reply scores must be finite and between 0 and 1. An expired claim records a failed judge score without issuing another request. Ordinary evaluation workflow steps still use safe mode.

The scheduler locks the eval row, collects completed outputs, and reserves available slots before dispatching steps. Queued, running, and waiting runs occupy slots. The ordinary run reconciler can recover committed steps if dispatch fails. The worker treats any run carrying `eval_run_id` as an evaluation and uses safe mode. The run API and trace writer label its mode `eval`. The run keeps that label and its safe-mode behavior if the parent eval is deleted.

The scheduler saves the score array, item pass flag, execution cost, and latency in the same update as the final item status. A successful item passes when every configured scorer passes, and its pass flag is `null` when there are no scorers. An unsuccessful execution fails the item. `costUsd` is the workflow execution cost as a decimal string. It is `0.000000` for eval-mode runs because the worker mocks billable calls, and `null` when the linked run is missing or its eval mode cannot be confirmed. `latencyMs` measures workflow execution in whole milliseconds, using creation as the start if the run never started. These measurements cover the linked workflow run. Judge calls run separately. Missing or out-of-range timings yield `null`. Evaluations completed before score persistence can contain unset measurements.

The dataset detail page lists evaluations using `GET /api/v1/datasets/:id/evals`. The report route returns the same `evalRun`, `results`, and `nextOffset` fields, plus the dataset name, workflow version label, and a `summary` for the whole evaluation. The summary counts finished items, calculates pass rate over graded items, averages recorded scores, sums known workflow costs, and finds the median of recorded runtimes. Metrics with no observations are `null`. The report reads its summary and item page from the same database snapshot.

Each page of results includes an input preview, item ID, run ID, execution status, `scores`, `passed`, `costUsd`, and `latencyMs`. The report requests full saved values for one item when its input and output are opened. The item endpoint verifies workspace access and evaluation membership. The eval run's status reflects execution, while the item pass flag reflects grading.

The comparison endpoint checks workspace membership for both runs and requires distinct evaluations from the same dataset. `a` is the baseline and `b` is the candidate. The response includes both full-run summaries and a page of matched item results from one database snapshot. PostgreSQL matches items by dataset item ID and compares their saved inputs and expected outputs. The API checks for the same saved scorer settings. With comparable grades, a pass/fail change takes priority, then the change in mean score decides the label when both sides have scores. Missing items, edited snapshots, different scorers, unfinished results, and missing grades return `not_comparable` with a reason. The UI uses the existing item endpoint to load each side's full saved values on demand.

PostgreSQL stores one publish gate per workflow and checks that the workflow and dataset belong to the same workspace. Members can read gate settings, and owners can replace or remove them. The write API uses the evaluation scorer validator and accepts rule values from 0 to 1. Deleting a workflow removes its gate settings. A dataset linked to a gate can be deleted after the gate is removed or pointed at another dataset.

`POST /api/v1/workflows/:id/publish` validates the candidate and checks the gate while holding the workflow lock. With an enabled gate it creates an unnumbered workflow snapshot and a queued evaluation with `triggered_by = 'publish_gate'`. The nullable `eval_runs.publish_gate` field records the rule, current published version, optional baseline evaluation, and snapshot item count for the candidate. The scheduler runs and grades the items through the existing eval path without holding the publish lock. Only numbered versions can serve production traffic.

The publish API returns `202` with `evalRunId` and `reportUrl` while grades are pending. A follow-up `POST` with `evalRunId` checks that the gate, current published version, and dataset still match. A relative rule reuses the latest suitable completed eval of the current published version or queues a fresh baseline from the candidate's saved inputs. A passing candidate receives the next version number and any schedule update in the same transaction. A rejected attempt returns `422` with its report link, and a stale attempt returns `409` with its link. A retry of an already promoted candidate returns the same version.

Downstream replay accepts the same options as step replay. Supply `stepId` to choose the exact step record or omit it to use the latest iteration for that node in the source run. PostgreSQL stores the replay start node, safety setting, copied dependency results, and queued starting step before dispatch. Overrides apply to the starting node, and every executed node uses the saved safety setting. The scheduler runs the remaining path using its normal branch and join rules.

**Knowledge bases**
```
POST   /api/v1/workspaces/:ws/knowledge-bases
POST   /api/v1/knowledge-bases/:id/documents        (multipart upload → kb-ingest queue)
GET    /api/v1/knowledge-bases/:id/documents
```

**Conventions:** cursor pagination; Zod-validated bodies; RFC 7807 problem+json errors; `Idempotency-Key` header supported on run creation; OpenAPI spec generated at `/api/v1/openapi.json`.

### 9.2 WebSocket Protocol

The API serves `GET /api/v1/runs/live` as a WebSocket upgrade. Browser clients offer the protocols `traceai.run-events.v1` and `bearer.<access JWT>`. The gateway selects `traceai.run-events.v1`. Clients that can set request headers can send `Authorization: Bearer <access JWT>`. If an `Origin` header is present, it must match `WEB_ORIGIN`, which defaults to `http://localhost:3000` and also configures REST CORS.

```
Client → { "type": "subscribe",   "runId": "..." }
Client → { "type": "unsubscribe", "runId": "..." }
Server → { "type": "subscribed",   "runId": "..." }
Server → { "type": "unsubscribed", "runId": "..." }
Server → { "type": "error", "code": "run_not_found", "runId": "..." }
Server → { "type": "step.updated", "runId", "stepId", "nodeId", "iteration", "status", "attempt", "durationMs" }
Server → { "type": "run.updated",  "runId", "status", "finishedAt" }
```

- The handshake returns HTTP 401 for invalid credentials and HTTP 403 for a disallowed origin. The socket closes when its JWT expires.
- A subscription requires the same owner or member access as the REST run endpoint. A missing run and a run outside the client's workspace both return `run_not_found`.
- Send one command at a time and wait for its acknowledgement or error before sending the next. The gateway reports `request_pending` for an overlapping command, `invalid_message` for an invalid command, `subscription_limit` after 32 watched runs, and `subscription_unavailable` when it cannot establish a subscription.
- Each API instance shares one Redis subscription per watched run and releases it when the last watcher leaves. If the Redis subscription connection drops, the gateway closes affected sockets. PostgreSQL and the REST run endpoint hold the saved state. [Run event payloads](./workflow.md#b11-live-ui-updates)
- The web client loads `GET /api/v1/runs/:runId` before opening each socket and reads it again after `subscribed` to catch changes made during the handshake. Run and step events trigger coalesced snapshot reads so delayed events cannot overwrite saved status. A disconnected socket retries with backoff, and its outstanding reads are aborted.
- The REST run snapshot includes `run.mode` (`test` for a draft snapshot, `production` otherwise) and a `graph` when the saved layout is usable. The graph contains node IDs, labels, types, positions, and edge endpoints and branch labels. The run canvas combines this layout with step statuses from the same snapshot. On a failed run the API returns `failedStepId` when there is a recorded failed step. It prioritizes the latest failure at or before the run ended and uses the pinned node settings to skip failures the workflow was configured to continue past. The run page opens that attempt once and preserves the user's selection on later snapshots.
- The node inspector fetches `GET /api/v1/runs/:runId/steps/:stepId` for the selected step. It uses a user access token and requires owner or member access to the run's workspace. PostgreSQL holds the input, output, error, and captured log lines. The worker saves logs in the same lease-guarded update as the step outcome. The response includes the selected node's saved configuration when the pinned version supplies it. For HTTP nodes it exposes the method and host. For LLM nodes it exposes model parameters and reads the prompt separately from the recorded model span under the selected step span. Prompt display uses the existing content capture and redaction flow.
- The inspector and span details map known error codes, HTTP statuses, and recognizable older messages to fixed guidance for invalid JSON, authentication, request limits, and timeouts. HTTP and model executors record a fixed invalid-JSON reason for response parse failures. Trace summaries use fixed text and numeric HTTP statuses. The UI keeps the saved error visible below the hint.
- Output previews, cost totals, and per-step log streaming are planned extensions.

---

## 10. Security Architecture

| Area | Design |
|------|--------|
| **Authentication** | Users get a 15-minute JWT and a rotating HTTP-only refresh cookie. Workspace API keys use 32 random bytes and store a SHA-256 digest. Keys grant access to run creation and results within their workspace. |
| **Authorization** | Every query scoped by `workspace_id`; role checks in a Fastify preHandler (owner/editor/viewer matrix) |
| **Credential encryption** | `@traceai/crypto` generates a random 256-bit data key for each encryption and seals the value with AES-256-GCM. The local master key wraps the data key. The API stores the envelope in PostgreSQL and returns metadata. The worker uses the saved `key_version` to decrypt the value in memory when the OpenAI executor needs it. |
| **Secrets in traces** | Credential values never enter node inputs/outputs; HTTP auth headers are stripped from spans; redaction rules applied at ingest |
| **Sandboxing** | isolated-vm (JS), gVisor containers (Python, P2) |
| **SSRF** | IP range blocking + connect-time verification (section 7.6) |
| **Webhooks** | 128-bit bearer tokens, SHA-256 hashes in PostgreSQL, redacted API request URLs, and a shared rate limit of 60 deliveries per workflow per minute. HMAC signatures are planned. |
| **Approvals** | Signed single-use tokens (hash stored), expiry |
| **Transport** | TLS everywhere; HSTS; secure cookies |
| **Input validation** | Zod on every endpoint; size limits on bodies (1 MB default, uploads separate) |
| **Supply chain** | Lockfile, Renovate/Dependabot, osv-scanner, Trivy image scan in CI |
| **Audit** | `audit_logs` records credential and API key changes, initial owner membership, publishes, gate settings changes, and gate evaluation starts and rejections |

---

### Credential envelope format

The package returns `ciphertext`, a 12-byte `iv`, a 16-byte `authTag`, the `encryptedDek`, and `keyVersion`. The ciphertext and the locally wrapped data key both authenticate the workspace and credential IDs. The local wrapper also authenticates the key version and stores its own IV, tag, and ciphertext together in `encryptedDek`. [Node.js crypto](https://nodejs.org/api/crypto.html#cryptocreatecipherivalgorithm-key-iv-options)

The local API and worker use master-key version 1 from the same `MASTER_KEY`. The keyring can decrypt earlier versions when their master keys are available. Its interface accepts an asynchronous provider for future AWS KMS wiring. [AWS KMS envelope encryption](https://docs.aws.amazon.com/kms/latest/developerguide/kms-cryptography.html)

The worker resolves a credential using the workspace of the pinned run, the configured ID, and the executor's credential type. For OpenAI, the worker decrypts the matching envelope inside an executor callback and clears the plaintext buffer when the callback ends. The key goes into the authorization header for the fixed OpenAI endpoint. Prompts, step state, and logs receive no key. The worker rejects responses that repeat the key in output and drops retry metadata containing it. Safe-mode execution skips the lookup.

Workspace owners can create, rename, replace, and delete credentials. Workspace members can list and read metadata. For individual credentials, the API checks membership in the workspace that owns the record. The API uses explicit metadata projections for every response and returns generic errors for parser and database failures.

The API writes audit entries in the same PostgreSQL transaction as the action. Each entry has the workspace, actor, action, target, time, and selected metadata. Credential and key entries omit names, values, ciphertext, and key hashes. Gate entries omit scorer settings, inputs, and outputs. Target IDs stay readable after deletion. The read API is owner-only and paginates newest entry IDs first. It returns decimal IDs and cursors as strings to preserve their precision. There are no audit write endpoints. An identical gate save, a repeated deletion, or a retry of a completed publish or recorded gate rejection does not add a duplicate entry.

## 11. Scalability & Performance

| Component | Bottleneck | Strategy |
|-----------|------------|----------|
| API | Request CPU | Horizontal replicas behind the load balancer; stateless |
| Workers | Concurrent I/O | Horizontal; scale on BullMQ waiting count; per-process concurrency tuning |
| PostgreSQL | Write-heavy `step_runs` updates | Narrow hot-path updates, proper indexes, connection pooling (PgBouncer), partial indexes on active statuses; partition `step_runs` by month if needed |
| Redis | Single-thread ops | Small payloads only (IDs, not data); separate Redis for queues vs streams if needed |
| Ingest | Spans/sec | Horizontal; stateless; Redis Streams buffer |
| ClickHouse | Insert rate | Large batches (≥ 10k rows), ORDER BY tuned for workspace + time queries |
| Live updates | Fan-out | Per-run channels; clients only subscribe to visible runs |

**Hot-path rules:**
- Workers load compiled graphs from a cache (`graph:{versionId}`), not the DB, on every step.
- Upstream outputs are fetched in one query per step (`WHERE run_id = ? AND node_id = ANY(?)`).
- Large outputs are offloaded to S3 so `step_runs` rows stay small.

---

## 12. Monitoring the Platform Itself

The worker, scheduler, ingest receiver, and trace writer each expose a private `GET /metrics` endpoint backed by `prom-client`.

- **Worker** — `engine_steps_total{status,node_type}`, `engine_step_duration_seconds{status,node_type}`, `engine_scheduling_latency_seconds`, and `queue_stalled_total`. Step counts include retry attempts. Scheduling latency ends when the worker successfully enqueues the follow-up jobs.
- **Scheduler** — `queue_waiting_jobs`, `queue_active_jobs`, and `reconciler_repairs_total{kind}`. The scheduler samples live BullMQ job counts and records successful repairs as `re_enqueued`, `lease_expired`, or `timed_out`.
- **Ingest receiver** — `ingest_spans_received_total`, `ingest_spans_dropped_total{reason}`, and `stream_lag`. Received counts include decoded spans from authenticated requests. Dropped counts include spans rejected by the buffer. Stream lag measures the age of the oldest unsettled trace batch in seconds.
- **Trace writer** — `clickhouse_insert_duration_seconds{status}` and `ingest_trace_batches_dead_lettered_total{stage}`. The writer tracks successful and failed insert attempts, plus batches moved to the dead-letter stream.

See [Scraping platform metrics](./workflow.md#scraping-platform-metrics) for addresses and configuration.

**Planned metrics**
- `http_request_duration_seconds{route,status}`
- `llm_requests_total{provider,model,status}`, `llm_tokens_total`

**Grafana dashboard** — The optional Compose monitoring profile provisions the **TraceAI Platform Health** dashboard from `infra/grafana`. Prometheus reads the four services every 15 seconds using `infra/prometheus/prometheus.yml`. The dashboard shows scrape status, step outcomes and latency, queue depth and repairs, and ingestion and ClickHouse write health. API latency charts depend on the planned HTTP metrics.
**Logs:** structured JSON (pino) with `run_id`, `step_id`, `trace_id` for correlation.
**Platform alerts:** queue waiting > threshold for 5 min, stream lag > 60 s, reconciler repairs spike, API 5xx rate > 1%.

---

## 13. Deployment

### 13.1 Local (Docker Compose)

```yaml
services:
  postgres:     image: pgvector/pgvector:pg16
  redis:        image: redis:7  (appendonly yes)
  clickhouse:   image: clickhouse/clickhouse-server:24
  minio:        image: minio/minio
  api:          build: infra/docker/api.Dockerfile       ports: 4000
  worker:       build: infra/docker/worker.Dockerfile    deploy.replicas: 2
  scheduler:    build: infra/docker/scheduler.Dockerfile
  ingest:       build: infra/docker/ingest.Dockerfile    ports: 4318
  web:          build: infra/docker/web.Dockerfile       ports: 3000
  prometheus / grafana:  (optional profile "monitoring")
```

`pnpm dev` runs the apps natively with hot reload against the Compose data services. `pnpm db:migrate`, `pnpm ch:migrate`, and [`pnpm seed`](./workflow.md#seed-the-local-demo) (owner, workspace, template drafts, encrypted mock credential and Q&A dataset in a single database transaction) set up data.

[First template run](./workflow.md#a1-onboarding) uses the authenticated workflow creation route. POST /workspaces/:workspaceId/workflows accepts an optional templateSlug from @traceai/nodes. After the owner or member check, a single insert copies the selected graph into draftGraph and keeps the published definition empty. An unknown slug returns 400. Without a slug the draft is blank. The editor reads the matching sample from the shared catalog and submits the current graph through the existing test-run endpoint.

### 13.2 Production (AWS reference)

The [single VPS option](./workflow.md#single-vps-with-caddy-task-165) uses [Compose](../deploy/compose.yml) and [Caddy](../deploy/Caddyfile). Caddy routes the web hostname to Next.js and its API subdomain to Fastify, including live WebSocket connections. Only Caddy publishes ports. PostgreSQL, Redis, ClickHouse, MinIO and TLS certificates use named volumes on the host.

```
Route 53 → CloudFront (web static) → ALB
ALB → ECS Fargate services: web, api, ingest
ECS Fargate services (no public ingress): worker (autoscaled on queue depth via a CloudWatch custom metric), scheduler (1 task + leader lock)
RDS PostgreSQL (Multi-AZ optional) + pgvector
ElastiCache Redis (AOF)
ClickHouse: EC2 (single node to start) or ClickHouse Cloud
S3: payloads, documents
KMS: master key for credential encryption
Secrets Manager: DB/Redis/ClickHouse credentials
```

Infrastructure as code in `infra/terraform` (optional). Low-cost alternative for a demo: a single VPS running the Compose stack behind Caddy (automatic TLS).

### 13.3 Configuration (environment variables)

```
DATABASE_URL, REDIS_URL, CLICKHOUSE_URL, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD
S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY
MASTER_KEY (local, base64 for 32 bytes) | KMS_KEY_ID (planned production wiring)
JWT_SECRET, AUTH_GITHUB_ID/SECRET, AUTH_GOOGLE_ID/SECRET
INGEST_INTERNAL_TOKEN, OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
OTEL_SERVICE_NAME, OTEL_SDK_DISABLED
WORKER_CONCURRENCY=20, STEP_LEASE_SECONDS=60, RECONCILER_INTERVAL_SECONDS=30
WORKSPACE_STEP_CONCURRENCY=20
PAYLOAD_OFFLOAD_BYTES=262144, SPAN_PAYLOAD_OFFLOAD_BYTES=32768
DEFAULT_RETENTION_DAYS=30
```

---

## 14. Failure Modes

| Failure | Effect | Handling |
|---------|--------|----------|
| Worker crashes mid-step | Step stuck `running` | Lease expires → reconciler re-queues; BullMQ stalled detection; completed steps never re-run |
| Process dies after commit, before enqueue | Step `queued` with no job | Reconciler re-enqueues after 60 s |
| Redis data loss | Queues empty | Reconciler rebuilds from PostgreSQL (`queued`, expired `running`, due `waiting`) |
| PostgreSQL unavailable | No state transitions | Workers pause claiming (health check), jobs retry; API returns 503 |
| LLM provider 429/5xx | Step errors | Retry with backoff + Retry-After; provider rate limiter prevents bursts |
| LLM provider down for a long time | Many failed steps | Retries exhausted → step failed → alert fires; (P2) fallback provider per node |
| Ingest service down | Spans not received | OTel SDK buffers and retries; runs unaffected; dropped-span counter |
| ClickHouse down | Inserts fail | Spans stay in Redis Stream (bounded); writer retries; DLQ after repeated failure |
| Duplicate webhook delivery | Duplicate runs | Optional `Idempotency-Key` / dedup window per trigger |
| Malicious code node | Escape / resource abuse | Isolate memory/time limits, no host access; container isolation for Python |
| Huge node output | DB bloat, slow UI | Offload > 256 KB to S3; UI shows a preview and lazy-loads |

---

## 15. Key Architecture Decisions (ADR summary)

| # | Decision | Alternatives considered | Reason |
|---|----------|-------------------------|--------|
| ADR-1 | PostgreSQL as source of truth for execution state; Redis/BullMQ only for delivery | Redis-only state; Temporal | Transactions + row locks make correctness provable; building the engine ourselves is the core learning and interview value |
| ADR-2 | Build the execution engine in TypeScript first | Go from day one | Faster to ship with one language; the engine is isolated in `packages/engine`, so the scheduler core can be rewritten in Go later |
| ADR-3 | ClickHouse for traces | PostgreSQL + TimescaleDB, Elasticsearch | Best compression and aggregate speed for append-only spans; used by modern observability tools |
| ADR-4 | OpenTelemetry as the trace format | Custom JSON format | Industry standard; external SDK compatibility; GenAI semantic conventions |
| ADR-5 | Redis Streams between ingest and ClickHouse | Kafka, direct inserts | Already running Redis; enough for target throughput; Kafka adds ops weight (can swap later) |
| ADR-6 | isolated-vm for JS code nodes | Node `vm` module, Deno subprocess, containers | Real V8 isolation with memory limits at low latency; Node `vm` is not a security boundary |
| ADR-7 | Safe-mode replay mocks side effects by default | Always real execution | Prevents debugging from sending real emails or charging cards |
| ADR-8 | DAG with explicit Loop nodes (no arbitrary cycles) | General graphs with cycles | Keeps scheduling, termination, and UI comprehensible |
| ADR-9 | At-least-once execution, exactly-once state transitions, plus idempotency keys | Claiming exactly-once side effects | Exactly-once side effects across external APIs is not achievable in general; being explicit is more honest and more robust |

---

## 16. Benchmark & Chaos Harness

The local 200-run baseline uses `pnpm bench:mock-workflow` to exercise the API, PostgreSQL, Redis, and a worker with a ten-node mock workflow. [Baseline setup and result](./workflow.md#ten-node-mock-workflow-baseline)

**Load (k6, `bench/k6`):**
[Batch reports](./workflow.md#measure-a-k6-batch-task-157) combine k6 admission trends, workflow-scoped PostgreSQL timestamps and isolated worker histogram deltas. Worker scheduling excludes node execution and subsequent queue wait.
Both arrival-rate scenarios provision a separate published workflow per invocation. The shared harness checks run IDs and reports webhook throttling separately from accepted work. [Setup and smoke tests](./workflow.md#k6-load-scenarios)
- `runs_burst.js`: create 1,000 runs/min of a 10-node workflow with the mock LLM (200 ms latency) → measure end-to-end run latency, scheduling overhead, steps/sec.
- `webhook_spike.js`: 0 → 500 RPS spike on a webhook → API latency, queue growth, drain time.

**Chaos (`bench/chaos`):**
- `pnpm bench:worker-crashes` runs a four-node workflow 1,000 times by default. A Manual Trigger starts two mock LLM nodes in parallel, then a Merge collects both results. The runner waits for work to be accepted, then replaces a randomly selected benchmark worker after each independently sampled 5–15 second delay. The scheduler keeps running and recovers missed jobs and expired leases. PostgreSQL identifies finished runs in one query per status sweep, and the API verifies the outputs of those runs. [Local setup](./workflow.md#worker-crash-benchmark)
- The local checker records every successful status write in `traceai_bench.step_successes` in the same transaction as the step. The benchmark parent models an idempotent provider (PRD E-04, E-07). It retains replies by step key for one batch and counts actual mock executions in Redis. Worker replacement preserves this cache. Restarting the parent loses it. External APIs must support their own idempotency guarantees. When the workers stop, the runner saves that hash in `traceai_bench.mock_calls` so the SQL check can run again using PostgreSQL alone.
- For a larger stress run, set `TRACEAI_CHAOS_RUNS=10000`. The local runner terminates and replaces its own Node worker processes.
- **Invariant checker** (PRD §8.2, US-2). `bench/chaos/crash-invariants.sql` reads a single PostgreSQL snapshot and checks the four-node crash workload.
  - Every requested run must succeed and have a finish time.
  - Each run's pinned workflow version supplies the expected nodes. All four nodes are reachable at iteration zero. Missing, extra, unfinished, and retried steps fail the check.
  - Each `(run_id, node_id, iteration)` must have one saved success and one matching success write in the trigger history. The checker detects a lost success even when an extra row keeps the total unchanged.
  - The two mock nodes use distinct operations and a unique ticket per run. SQL reconstructs each expected prompt from the pinned version and saved input. Every mock key must have a counter and its call count must fit the recorded attempt count. An expired lease can cause the same attempt to execute again, so the Redis counter provides independent evidence.
- **Recovery report** (PRD E-04, ?8.2). Only the isolated benchmark tags worker slots with PostgreSQL application names. A trigger records when each step enters and leaves running status. PostgreSQL timestamps both the kill request and the replacement claim?s success write, so all measurements use the same clock. The saved crash and claim tables support offline checks.

**Ingestion (`bench/ingest`):**
- Synthetic OTLP generator → measure sustained spans/sec at the ingest service and trace-writer lag.
- [Task 158](./workflow.md#span-benchmark) uses the ingest HTTP route, Redis Stream and trace writer for throughput. It measures the API trace and dashboard readers with separate 1M and 10M ClickHouse fixtures. The PRD also lists 50M as a larger checkpoint.

[Local evidence and hardware](./benchmarks/README.md) live under `docs/benchmarks/`. The index links the source CSVs, JSON reports, k6 summaries and worker snapshots to the commands that produced them.
