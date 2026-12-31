# TraceAI: Project Context

**Purpose of this file:** one place that explains what TraceAI is, how it is designed, what is already built, and where the code differs from the design documents. Read this first, then go to the detailed docs.

**Last updated:** November 2026
**Detailed docs:** [`prd.md`](./prd.md) (requirements), [`architecture.md`](./architecture.md) (design), [`workflow.md`](./workflow.md) (user journeys, system flows, dev workflow), [numbered roadmap](./traceai-roadmap-numbered%20.md)

> The PRD calls the product "AI Workflow Automation & Observability Platform (name TBD)". The repository and the code use the name **TraceAI**.

---

## 1. What TraceAI is

A single platform to **build AI workflows visually, run them reliably, and monitor, debug and improve every run**.

```
Build → Run → Observe → Debug → Improve
```

The closed loop that makes it different from workflow builders (n8n, Langflow, Dify) and LLM observability tools (Langfuse, LangSmith):

**build → run → trace → replay → eval → gated publish**, all inside one product, on top of a durable execution engine.

### Who it is for
| Persona | Need |
|---|---|
| Builder Dev (primary) | Prototype AI pipelines fast, run them reliably, debug a failure in under a minute |
| AI Engineer (primary) | Compare prompt/model versions on a dataset and ship the better one with evidence |
| Ops / Automation Operator (secondary) | Build from a template, get alerted on failures, understand errors |

### Goals (v1)
1. **Visual building** without code (code nodes for advanced users)
2. **Reliable execution**: survives worker crashes, API failures, long waits, with no lost progress and no duplicated side effects
3. **Full observability**: every run and step traced (input, output, prompt, model, tokens, cost, latency, error)
4. **Fast debugging**: from a failed run to a replayed step in seconds
5. **Verified improvement**: datasets, evals, version comparison, publish gates
6. **Engineering proof**: benchmarks and chaos tests published in the repo

### Not in v1
Hundreds of integrations, a node marketplace, mobile apps, on-prem/SSO/SOC 2, model training, billing, real-time multi-user co-editing.

---

## 2. Core concepts

| Term | Meaning |
|---|---|
| **Workspace** | Top-level container for workflows, credentials, datasets, members |
| **Workflow** | A directed graph of nodes and edges |
| **Workflow version** | Immutable snapshot of a graph. One version is "published" |
| **Draft graph** | The graph being edited. Autosaved in `workflows.draft_graph` |
| **Node / Edge** | One unit of work / a connection between nodes |
| **Trigger** | What starts a run: manual, webhook, schedule, API |
| **Run / Step** | One execution of a workflow version / one execution of one node inside a run |
| **Trace / Span** | Observability record of a run / one timed operation inside it |
| **Credential** | Encrypted secret used by nodes |
| **Dataset / Eval / Scorer** | Test inputs / running a version against a dataset / a function that grades an output |
| **Replay** | Re-executing a past step with its original input, optionally with edited config |
| **Publish gate** | Rule that blocks publishing when eval scores drop below a threshold |

---

## 3. Architecture at a glance

### Principles
1. **PostgreSQL is the source of truth for execution state.** Redis only delivers work. Any job can be lost and the system still recovers.
2. **Execution and observability are decoupled.** Tracing is asynchronous and can never fail or slow a run.
3. **Stateless services scale horizontally** (API, workers, ingest).
4. **One node interface.** Every node is a schema plus an executor.
5. **Safe by default.** Credentials are decrypted only in workers, code runs in a sandbox, replays mock side effects.
6. **Measurable.** Every claim is backed by a reproducible benchmark.

### Services (target design)
| Service | Responsibility |
|---|---|
| `web` | Next.js UI: canvas, run views, trace viewer, dashboards, datasets, evals |
| `api` | Fastify REST API, auth, RBAC, workflow CRUD, run creation, webhooks, replay, evals, WebSocket gateway |
| `worker` | Pulls step jobs from BullMQ, runs node executors, persists state, advances runs, emits spans |
| `scheduler` | Cron triggers (leader-elected), reconciler, alert evaluator, retention jobs |
| `ingest` + trace writer | OTLP receiver, PII redaction, cost calculation, Redis Streams to ClickHouse |
| `python-sandbox` (P2) | Python code nodes in gVisor containers |

### Tech stack
| Layer | Choice |
|---|---|
| Language | TypeScript (strict) everywhere |
| Monorepo | pnpm workspaces + Turborepo |
| Frontend | Next.js (App Router), React, Tailwind, shadcn/ui, TanStack Query, Zustand |
| Canvas / editors | React Flow (`@xyflow/react`), Monaco |
| API | Fastify + Zod |
| Database | PostgreSQL + pgvector, Drizzle ORM + drizzle-kit |
| Queue | BullMQ on Redis |
| Trace store | ClickHouse, fed through Redis Streams |
| Object storage | S3 (MinIO locally) |
| Telemetry | OpenTelemetry (OTLP/HTTP) with GenAI semantic conventions |
| Sandbox | isolated-vm (JS), Docker + gVisor (Python, P2) |
| Testing | Vitest, Playwright, k6, fast-check |
| Platform metrics | prom-client, Prometheus, Grafana |
| CI / deploy | GitHub Actions, Docker Compose, AWS reference (or a VPS with Caddy) |

---

## 4. Repository layout

### Target layout (from `architecture.md`)
```
apps/        web, api, worker, scheduler, ingest
packages/    engine, nodes, llm, db, clickhouse, telemetry, sandbox, crypto, shared, sdk-ts, ui
infra/       docker, compose, terraform, grafana
bench/       k6, chaos, ingest
docs/        prd.md, workflow.md, architecture.md, ADRs, benchmark reports
.github/     workflows (CI)
```

### What exists today
The git root is `TraceAI/`. The project lives in `TraceAI/traceai/`. The CI file is `TraceAI/.github/workflows/ci.yml` and uses `working-directory: traceai`.

| Path | State |
|---|---|
| `apps/web` | **Built (editor part).** Public homepage, login, signup, workflow list, workflow editor with autosave |
| `apps/api` | Fastify routes for auth, workflows, runs, credentials, API keys, and workspace metrics |
| `packages/db` | **Built.** Drizzle schema, migrations, seed |
| `packages/nodes` | **Built.** Node definitions, config schemas, shared graph validator, expression hints |
| `packages/engine` | **Started.** Types, step error helpers, graph compiler, expression resolver, and BullMQ dispatcher |
| `apps/worker` | **Started.** Step claims, Redis graph cache, guarded run startup, and basic scheduling after step completion |
| `apps/scheduler` | Runs Redis leader election, the 30-second reconciler, scheduled workflows, and the 60-second alert evaluator. Start it with `pnpm --filter @traceai/scheduler start`. |
| `apps/ingest` | Authenticated OTLP/HTTP receiver with validation, redaction, cost estimates, and Redis buffering. Large batches are stored in S3 or MinIO. Start it with `pnpm --filter @traceai/ingest start`. |
| `packages/llm` | **Started.** Shared TypeScript contract, a local mock provider, and OpenAI chat |
| `packages/telemetry` | OpenTelemetry SDK, background export, and workflow and provider spans |
| `packages/clickhouse` | Migrations for the spans table and minute metrics. Fresh Compose volumes apply them automatically. |
| `sandbox`, `crypto`, `shared` | Folders exist, no code yet |

---

## 5. Data model (summary)

Full column lists are in `architecture.md` section 4. The shape:

```
users ─< memberships >─ workspaces ─< workflows ─< workflow_versions ─< runs ─< step_runs
                                   ─< credentials, api_keys, datasets, knowledge_bases, alert_rules
workflows ─< triggers          datasets ─< dataset_items, eval_runs ─< eval_results
```

Key rules:
- `step_runs` has `unique(run_id, node_id, iteration)`. This is what stops a step from being recorded twice.
- Run statuses: `queued, running, waiting, succeeded, failed, cancelled, timed_out`.
- Step statuses: `pending, queued, running, retrying, waiting, succeeded, failed, skipped, cancelled`.
- Run modes: `production, test, replay, eval`.
- Every transition is one conditional `UPDATE ... WHERE status = <expected>`. If the expected status does not match, the transition is rejected.
- The API stores credentials as AES-256-GCM envelopes and returns metadata. Owners manage credentials, and members can read metadata in their workspace. The OpenAI executor decrypts a configured credential inside the worker when it needs to make a request.
- Large outputs (over 256 KB) are stored in S3 with a pointer.

Observability data (spans) lives in **ClickHouse** because it is append-only and aggregate-heavy. Execution state lives in **PostgreSQL** because it needs transactions and row locks.

---

## 6. Execution engine design

### Run creation
In one transaction: insert the run, insert a `step_runs` row for every node (`pending`), mark the trigger step `succeeded`, mark nodes whose dependencies are satisfied as `queued`. After `COMMIT`, enqueue BullMQ jobs with `jobId = runId:nodeId:iteration:attempt`. Return `202 { runId }`.

### Step execution (worker)
1. Claim the matching queued step or due retry and give it a 60-second lease. Renew it every 20 seconds while the attempt is active.
2. Load the compiled graph (Redis cache) and upstream outputs. Resolve `{{ }}` expressions into an input snapshot.
3. Run the executor with a fresh `AbortSignal` deadline based on the node's `timeoutSeconds`. A timeout is a retryable step error.
4. Save the result or scheduled retry in `advance()` and commit. Then publish the resulting jobs.

### `advance()`
Runs inside the step-completion transaction, with `SELECT ... FOR UPDATE` on the run row so two branches finishing together cannot both schedule a merge node. It marks children `queued` when their parents are satisfied, propagates `skipped` for branches not taken, applies Merge `all`/`any`, and sets the final run status.
- `continueOnError = false`: the run fails and remaining steps are cancelled.
- `continueOnError = true`: the step is `failed`, its output is `{ error }`, and downstream continues.

### Retries
The worker classifies failures and saves the result in `StepError.retryable`. Temporary connection failures, timeouts, HTTP 408/425/429/5xx, and provider overload can be retried. Validation errors, authentication errors, certificate failures in HTTP nodes, sandbox errors, and cancellations are non-retryable. The engine calculates exponential backoff with jitter and honors `Retry-After`. The worker saves the next attempt and due time before publishing a delayed job. The reconciler recovers missing retry jobs when due. Tracing each attempt is planned. See the [retry flow](./workflow.md#b6-retry-flow).

### Crash recovery (three layers)
1. BullMQ stalled-job detection
2. Claim check (completed steps are never re-run)
3. Reconciler every 30 s: re-enqueue `queued` steps with no job, reset `running` steps whose lease expired, enqueue due delays, time out runs past `max_duration`

### Guarantees
**At-least-once execution, exactly-once state transitions, plus idempotency keys.** Exactly-once side effects across external APIs are not claimed (ADR-9).

### Other decisions
- DAG with explicit Loop nodes, no arbitrary cycles (ADR-8)
- Safe-mode replay mocks side effects by default (ADR-7)
- Engine written in TypeScript first, isolated in `packages/engine` so the scheduler core could move to Go later (ADR-2)
- Each JavaScript node attempt runs in a fresh `isolated-vm` isolate inside a child process with memory, time, and payload limits (ADR-6).
- The HTTP node checks literal addresses and every DNS answer at connect time. It blocks private, loopback, link-local, special-purpose, and cloud metadata addresses. Redirects return errors.

### Expressions
`{{ }}` is resolved by a small safe resolver, **no `eval`**. Allowed functions: `json`, `upper`, `lower`, `length`, `default`, `now`.

---

## 7. Observability design (summary)

The API, scheduler, and worker batch OpenTelemetry exports when an OTLP endpoint is configured. Run spans are recorded after a committed final status. Step, GenAI, and HTTP spans share the run trace. GenAI spans include the requested model and available response model, token counts, and finish reason. PostgreSQL stores each run's trace ID and each step's latest recorded span ID. The run and step detail API responses expose the saved IDs. See [Observability Design](./architecture.md#8-observability-design).

One trace per run, one span per step, child spans for LLM, tool and HTTP calls, following OpenTelemetry with GenAI attributes (model, tokens, finish reason). Ingest validates, redacts, and prices OTLP batches, then adds them to `spans:stream`. Large batches go to object storage and Redis holds their references. The full buffer returns HTTP 429. Start the writer with `pnpm --filter @traceai/ingest start:writer`. It resolves workspace ownership, writes up to 10,000 rows per ClickHouse insert, and removes each completed entry. Five failures move an entry to `spans:dlq`. The ClickHouse spans table has a 30-day expiry. Live UI updates use Redis Pub/Sub on `run:{runId}` and a WebSocket gateway.

---

## 8. Security (summary)

- Access JWT (15 min) plus a rotating refresh token in an httpOnly cookie. Workspace API keys store only a hash.
- Every query is scoped by `workspace_id`. Role checks (owner, editor, viewer) in a Fastify `preHandler`.
- Credentials decrypted only inside worker memory. Auth headers are stripped from spans.
- Zod on every endpoint, body size limits, rate limits on public endpoints.
- Code nodes run in a sandbox with memory and time limits and no network or filesystem access.

---

## 9. Roadmap progress

Source: [numbered roadmap](./traceai-roadmap-numbered%20.md). Task numbers follow the original spreadsheet. Week and day labels below provide context.

| Week | Day | Status |
|---|---|---|
| **1** | 1. Monorepo, TypeScript/ESLint/Prettier/Vitest, Git conventions | Done |
| | 2. Docker Compose, `.env.example`, scripts, container check | Done |
| | 3. Drizzle, tables, indexes, seed | Done |
| | 4. Fastify, auth, workspace role check, auth integration tests | Done |
| | 5. Next.js + Tailwind + shadcn/ui, login/signup/list pages, typed API client + TanStack Query | Done |
| | 6. GitHub Actions, README, catch up | **Partial.** CI runs lint, typecheck and web build. API integration tests are not in CI yet. README done |
| **2** | 1. React Flow canvas, Zustand store, shortcuts | Done |
| | 2. Node palette, drag and drop, custom node, connection rules | Done |
| | 3. `NodeDefinition`, `GET /api/v1/nodes`, schema-driven config form, config panel | Done |
| | 4. Node schemas, Monaco, common settings, expression input | Done |
| | 5. Shared graph validator, rules, red badges and problems list | Done (the "missing credential" rule is skipped until credentials exist) |
| | 6. Autosave of `draft_graph`, reload check | Done in code with automated tests. Undo/redo skipped (optional) |
| **3** | 1. `NodeResult`/`ExecContext`/`StepError` types, compiler, compiler tests | Done (tasks 43–45) |
| | 2. Safe expression resolver and tests | Done (tasks 46–49) |
| | 3. Run creation, job dispatch, worker claims, graph cache, guarded transitions, and `advance()` | Done through task 57, including final run status and `continueOnError`. |
| | 4. LLM providers and node executors | Adapter interface, mock provider, OpenAI chat, and five executors complete (tasks 58–61). |
| | 5. Scheduling and end-to-end verification | Done (tasks 62–64). Table-driven and fast-check tests cover `advance()`. Both branches of a workflow passed the [local API-to-worker smoke check](./workflow.md#local-api-to-worker-smoke-check). |
| **4** | 1. Retry classification, backoff, attempts, timeouts | Done (tasks 65–68). The worker aborts timed-out attempts and uses the retry budget to decide whether to schedule another attempt. |
| **4** | 2. Step leases, scheduler, reconciler | Done (tasks 69–71). The elected scheduler recovers lost jobs, expired leases, due delays, and overdue runs. |
| **4** | 3. Durable Delay, cancellation, run deadline | Done (tasks 72–74). The worker and scheduler enforce the optional run duration. |
| **4** | 4. Idempotency and workspace concurrency | Done (tasks 75–76). Workers enforce a shared limit on active steps per workspace. |
| **4** | 5. Credential security, HTTP safety, and JavaScript isolation | Done (tasks 77–81). The worker decrypts credentials on demand, guards HTTP destinations, and runs JavaScript in a child process with a fresh isolate. |
| **4** | Webhook and schedule triggers | Done (tasks 82–83). Webhooks return HTTP 202 with a run ID. Published schedules start runs at their configured local times. |
| **4** | Workspace API keys | Done (task 84). Owners issue and revoke keys. Keys start runs and read results in their workspace. PostgreSQL stores the secret as a SHA-256 hash. |
| **4** | Ten-node mock workflow baseline | Done (task 85). All 200 runs succeeded, with 2,000 successful steps and 400 verified mock replies. See the [baseline command and result](./workflow.md#ten-node-mock-workflow-baseline). |
| **4** | Worker crash benchmark | Done (task 86). The 200-run batch succeeded with 53 worker terminations and replacements at ten-second intervals. See the [crash benchmark](./workflow.md#worker-crash-benchmark). |
| **4** | Crash benchmark invariant check | Done (task 87). After 61 worker replacements and recovery, all 200 runs finished and all 2,000 successful steps had exactly one committed success write. See the [crash benchmark result](./workflow.md#worker-crash-benchmark). |
| **4** | Crash benchmark fixes | Done (task 88). Workers defer the same attempt if Redis cannot confirm a workspace permit. The benchmark polls less often and passed in one invocation with 43 worker replacements. See the [crash benchmark result](./workflow.md#worker-crash-benchmark). |
| **5** | Redis run and step events | Done (task 89). The API, worker, and scheduler publish committed status changes to `run:{runId}`. See the [event payloads and delivery behavior](./workflow.md#b11-live-ui-updates). |
| **5** | Authenticated WebSocket gateway | Done (task 90). The API checks the access JWT and workspace membership before forwarding run events. It shares one Redis subscription for each watched run. See the [WebSocket protocol](./architecture.md#92-websocket-protocol). |
| **5** | Reconnect run status | Done (task 91). `/runs/<runId>` loads saved state before connecting and refreshes after subscribing. The client recovered a final status after a controlled disconnect in a local HTTP and WebSocket test. See the [live run flow](./workflow.md#b11-live-ui-updates). |
| **5** | Live node states on the canvas | Done (task 92). The run page draws the published version with a live badge for each node. A local gateway test verified `queued`, `running`, and `succeeded` badge data. See the [live run flow](./workflow.md#b11-live-ui-updates). |
| **5** | Node inspector | Done (task 93). The run page shows the selected step's saved input, output, log lines, and error. A local smoke check verified that real JavaScript success and failure outcomes reach the inspector API. See the [live run flow](./workflow.md#b11-live-ui-updates). |
| **5** | Test run from the editor | The editor sends the current canvas and sample JSON. A saved draft snapshot powers the live run page, while production keeps using published versions. See [Test Run from the Editor](./workflow.md#a3-test-run-from-the-editor). |
| **5** | Publish a workflow version | Publish validates the current canvas and saves a new numbered version. The editor shows graph errors or the version number. Existing runs keep the version they started with. See [Publish](./workflow.md#a4-publish). |
| **5** | Version history and restore | The editor lists published versions newest first. Restore copies one version into the editable draft. See [Restore an earlier draft](./workflow.md#restore-an-earlier-draft). |
| **5** | Version diff | The API compares two published versions of a workflow and returns added, removed, and changed nodes and connections. See [Compare published versions](./workflow.md#compare-published-versions). |
| **4 to 8** | Remaining reliability, security, live UI, tracing, metrics, replay, evals, proof, ship | Pending |

### Planned order for the demo
Finish the core path first: **build, run, trace, replay, eval, gated publish**. These can wait until the core path works end to end: retries and leases (Week 4 Day 1-3), metrics, alerts and Grafana (Week 6), chaos and benchmarks (Week 8), the blog post.

---

## 10. What is built today

### API (`apps/api`)
| Method and path | Purpose |
|---|---|
| `GET /health` | Health check |
| `POST /auth/signup`, `/auth/login`, `/auth/refresh`, `/auth/logout` | Auth. argon2 hashing, access JWT 15 min, refresh token 7 days in httpOnly cookie `traceai_refresh` (path `/auth`) |
| `GET /workspaces`, `POST /workspaces` | List and create workspaces (creator becomes owner) |
| `GET /workspaces/:workspaceId/access` | Membership and role check |
| `GET /api/v1/nodes` | Node catalog (type, label, description, category) |
| `POST /workspaces/:workspaceId/workflows` | Create workflow (empty draft) |
| `GET /workspaces/:workspaceId/workflows` | List workflows |
| `GET /workflows/:workflowId` | Read a workflow |
| `PATCH /workflows/:workflowId/draft` | Save the draft graph (shape check, max 500 nodes and 2000 edges) |
| `POST /api/v1/workflows/:workflowId/publish` | Validate and compile `draftGraph` or the saved draft, then create an immutable version. Applies schedule settings and returns the next fire time for a Schedule Trigger. |
| `GET /api/v1/workflows/:workflowId/versions` | List published version IDs, numbers, and dates, newest first. |
| `GET /api/v1/versions/:a/diff/:b` | Compare two published versions of one workflow from `a` to `b`. |
| `POST /api/v1/versions/:versionId/restore` | Copy a published version into its workflow draft and return the saved draft to the editor. |
| `POST /api/v1/workflows/:workflowId/triggers` | Issue or replace the workflow's webhook path. Requires workspace access. |
| `POST /hooks/:webhookToken` | Start a run from the latest published version using the JSON request body. Returns `202 { runId }`. |
| `POST /api/v1/workflows/:workflowId/runs` | Create a run and its steps from a workflow version, then dispatch ready steps after commit |
| `POST /api/v1/workflows/:workflowId/test-runs` | Validate the submitted draft and create a test run with sample JSON. Returns `202 { runId }` to a signed-in owner or member. |
| `GET /api/v1/runs/:runId` | Read run status and step results with a user token or workspace API key |
| `POST /api/v1/runs/:runId/rerun` | Start a fresh run with the saved input and original version or a same-workflow published version. Requires a user access token and returns `202 { runId }`. |
| `GET /api/v1/workspaces/:workspaceId/runs` | List matching runs by workflow, status, creation date, duration, recorded LLM cost, and trace error text, 50 at a time using a cursor |
| `GET /api/v1/runs/:runId/steps/:stepId` | Read one step's saved input, output, logs, and error with a user access token and run workspace membership |
| `GET /api/v1/runs/:runId/trace` | Read span IDs, parent links, timing, status, and node metadata from ClickHouse with a user access token and run workspace membership |
| `GET /api/v1/runs/:runId/trace/spans/:spanId` | Read one span's recorded prompt, response, model, token counts, cost, and error with a user access token and run workspace membership |
| `GET /api/v1/workspaces/:workspaceId/metrics` | Read ClickHouse totals and p50, p95, and p99 latency for an authorized workspace |
| `GET` and `POST /api/v1/workspaces/:workspaceId/api-keys` | List metadata or create a key. Creation returns the secret once. |
| `DELETE /api/v1/api-keys/:keyId` | Revoke a workspace API key |

Access rules: a workflow of another workspace answers `404` (its existence is not revealed). Listing or creating in a workspace you are not in answers `403`.

CORS allows `http://localhost:3000` with credentials and methods GET, POST, PUT, PATCH, DELETE.

### Web (`apps/web`)
| Route | What it does |
|---|---|
| `/login`, `/signup` | Forms using `lib/api.ts` and TanStack Query mutations |
| `/workflows` | Opens the first workspace or creates one for a new account. Search workflows by name, sort by name or update time, open a row, or choose **New workflow**. **Templates** opens the starter picker. Search and sort use the loaded workspace list. The summary shows the total, the count updated in the last seven days at fetch time, and the latest change. |
| `/workflows/[workflowId]` | Editor: node palette, canvas, settings panel, autosave status |
| `/workflows/demo` | Early demo canvas without persistence |
| `/runs` | Workspace run table with filters and Previous / Next controls. Run IDs open the existing run detail view. |

Editor details:
- **Web theme (PL-08):** Use the half-circle button beside Menu on Workflows, Runs or Dashboard. Light mode uses a mint dot grid, pastel buttons and navy previews. Dark mode uses #121314 for the canvas and #181A1C for panels. The root layout restores `traceai-theme` from local storage before paint. CSS and Monaco follow the same root class. Inter is the UI font. JetBrains Mono is used for IDs, JSON and metrics. Theme tokens and React Flow colors live in `apps/web/src/app/globals.css`. Template previews read the existing nodes and edges.
- **Canvas:** pan, zoom, minimap, snap-to-grid (16 px), drag from palette, connection rules, problems list with click-to-focus. Dropping an output on a node card uses its input handle and the same validation and autosave as a direct connection. Delete or Backspace removes the selection. Ctrl+A selects all nodes and Ctrl+D duplicates selected nodes and their internal connections. On macOS, Command also works for both shortcuts.
- **Graph store (Zustand):** nodes, edges, selection, `addNode`, `duplicateSelected`, `updateNodeConfig`, `updateNodeSettings`, `loadGraph`.
- **Settings panel:** forms are generated from each node's Zod schema (`z.toJSONSchema` into `lib/config-fields.ts`). Monaco for `code` and `headers`. A Monaco-based expression editor with `{{ }}` autocomplete for `prompt`, `url`, `body`, `expression`. A "Common settings" section (timeout, retries, continue on error) for non-trigger nodes. Invalid values are still saved so the validator can flag them.
- **Autosave:** the store is watched, the graph is serialized without UI-only fields and without run status, saved with `PATCH` after 1 s of quiet, retried after 5 s on failure, and flushed on leaving the page. Save status shows in the editor.
- **API client (`lib/api.ts`):** access token kept in memory, refreshed from the httpOnly cookie on page load and on `401`.

### Worker (`apps/worker`)

The worker locks the run before claiming a step by run, node, and iteration. It accepts queued or running runs and claims due Delay resumes on waiting runs. It loads the compiled graph through Redis. A graph load failure rolls the claim back.

The worker saves the step input, resolves templates, and executes LLM, Condition, HTTP, Merge, JavaScript, or Delay from the pinned workflow version. The result goes to `advance()`, which updates child and run status. Delay saves a wake-up time and returns its saved input when due. An unhandled failure closes the run and cancels outstanding work outside the running steps. A tolerated failure passes `{ error }` downstream. The worker publishes new jobs after commit. The API completes trigger-only runs at creation. See the [worker execution flow](./workflow.md#b4-step-execution-flow-worker).

Workspace owners and members can cancel runs through the API. PostgreSQL immediately closes the run and its unclaimed steps. A Redis flag signals running workers to abort. Steps that finish after cancellation are marked cancelled, and the reconciler closes steps whose workers lost their leases. See the [cancellation flow](./workflow.md#b10-cancellation).

Run creation accepts optional `maxDurationMs`. The deadline starts at creation and includes queueing, retry delays, and Delay waits. Workers enforce it before executing jobs and accepting results. The reconciler closes overdue runs without an active worker.

Each step has a stable `ExecContext.idempotencyKey`. The HTTP node uses it by default on write requests and accepts a custom key or template. See [HTTP idempotency](./workflow.md#b7-crash-recovery).

Workers use Redis to share workspace capacity. The default is 20 active steps per workspace, set by `WORKSPACE_STEP_CONCURRENCY`. Full workspaces defer steps without using a retry attempt.

### Packages
- **`@traceai/db`:** tables `users`, `workspaces`, `memberships`, `credentials`, `workflows` (with `draft_graph`), `workflow_versions`, `workflow_runs`, `step_runs`, `webhook_triggers`, and `schedule_triggers`. Run `pnpm db:migrate` to apply pending migrations. Migration `0007_step_retry` adds `attempt` and `retry_at`. Migration `0008_step_lease` adds `lease_id` and `lease_expires_at`. Migration `0009_run_recovery` adds `queued_at`, `resume_at`, and `max_duration_ms`. Migration `0010_credentials` adds the credential metadata and envelope table. Migration `0011_webhook_triggers` stores webhook token hashes and rate-limit counters. Migration `0012_schedule_triggers` stores each active schedule's version and next fire time. Migration `0014_step_logs` adds nullable `step_runs.logs` for the node inspector. Seed the demo with `pnpm --filter @traceai/db seed`.
- **Run and step transitions:** `transitionRun` and `transitionStep` update a row only if its current status matches the expected status. A successful update returns the row with its new status and timestamps. Stale updates return `undefined`. Invalid transition pairs throw before writing.
- **`@traceai/nodes`** (source-only, web uses `transpilePackages`): Shared graph validation and schemas for Manual, Webhook, and Schedule triggers plus LLM, Condition, Merge, Delay, HTTP, and JavaScript. Uses `cron-parser` to validate cron expressions and calculate their next fire time.
- **`@traceai/engine`:** `NodeResult`, `ExecContext`, `StepError` types and `createStepError` / `describeStepError` helpers.
- **`@traceai/llm`:** `LLMProvider` types, `MockProvider` for local tests, and `OpenAIProvider` for chat with a caller-supplied API key. Run `pnpm --filter @traceai/llm test` for provider tests. See [architecture section 7.4](./architecture.md#74-llm-adapter-packagesllm).

### Shared graph validator (`packages/nodes/src/graph-validator.ts`)
Used by the web app today and meant to be used by the API on save and publish.
- `getConnectionError(link, nodes, edges)` for live checks while drawing an edge.
- `validateGraph(graph)` returns every problem. Codes: `unknown-node-type`, `self-loop`, `trigger-incoming`, `cycle`, `no-trigger`, `disconnected`, `dangling-edge`, `invalid-config`, `invalid-json`, `bad-reference`.

### Tests
| Package | Tests |
|---|---|
| `apps/api` | Auth and workflow integration tests against PostgreSQL. Workspace metrics tests cover access, query validation, and ClickHouse responses. |
| `packages/nodes` | Graph validator tests |
| `packages/engine` | Step error helpers, graph compiler, expression resolver, and BullMQ dispatcher tests |
| `apps/worker` | Unit tests for executors and table-driven `advance()` cases. The fast-check property test checks scheduling and duplicate completions on generated graphs. PostgreSQL and Redis integration tests cover run-row locking, rollback, and job delivery. |
| `apps/web` | Graph serialize round-trip tests |

---

## 11. Differences between the code and the design docs

The design docs describe the finished product. The code is earlier and some choices differ. **These need a decision before the compiler (Week 3 Day 1) and the run engine are built**, because the compiler reads the saved graph and the executors use these types.

| Area | Design docs | Code today | Suggested action |
|---|---|---|---|
| **Graph JSON** | `schemaVersion`, nodes with `type: "trigger.webhook"`, top-level `config` and `settings` | React Flow format: `type: "workflow"`, data in `node.data = { label, nodeType, config, settings }` | Add a conversion step in the compiler, or add `schemaVersion` and flatten on publish. Decide before Week 3 |
| **Node type ids** | `trigger.manual`, `ai.llm`, `logic.condition`, `action.http`, `code.javascript` | `manual-trigger`, `llm`, `condition`, `merge`, `delay`, `http`, `javascript` | Pick one scheme and migrate. Changing later breaks saved graphs |
| **Node categories** | lowercase `trigger, ai, logic, action, code, data, output` | `Triggers`, `AI`, `Logic`, `Actions` | Align when the node set grows |
| **`NodeDefinition`** | also has `outputSchema`, `sideEffect`, `credentialTypes`, `defaults`, `execute`, `mock` | Shared metadata includes `sideEffect`. The worker owns the `execute()` and `mock()` handlers. | Add more metadata as nodes need it |
| **`NodeResult`** | `kind: 'success' \| 'wait' \| 'error'`, with `branch` | `status: 'success' \| 'waiting' \| 'error' \| 'skipped'`. Delay uses `waiting` with `resumeAt`. | Extend the waiting result for approvals when they are implemented. |
| **`ExecContext`** | has `stepId`, a credential accessor, `idempotencyKey`, `tracer`, `logger` | has `useCredential`, `idempotencyKey`, `attempt`, `iteration`, `settings`, `trigger`, and `log` | Align remaining fields with section 7.1 |
| **Expression variables** | `{{trigger.body.message}}`, `{{nodes.classify.output.category}}` | autocomplete offers `input` and `trigger` only | Extend when the resolver (Week 3 Day 2) is built |
| **Table names** | `runs`, `step_runs` | `workflow_runs`, `step_runs` | Rename or keep, but update `architecture.md` |
| **`workflows` table** | `draft_graph`, `published_version_id`, `created_by` | `draft_graph`, `definition` (not null), no `published_version_id` | Replace `definition` with `published_version_id` when versions are built |
| **`workflow_versions`** | `graph`, `status`, `note`, `created_by` | `definition`, `version` | Rename to `graph` and add the missing columns |
| **Other tables** | `triggers`, `api_keys`, `approvals`, datasets, evals, alerts, `model_pricing`, `audit_logs` | `webhook_triggers` and `schedule_triggers` store active triggers. Migration `0013_api_keys` stores key hashes and workspace ownership. `model_pricing` stores dated input and output rates per model. Migration `0023_datasets` stores datasets and test items. Migration `0025_eval_runs_results` stores evaluations and their item results. | Add the remaining tables with their features. |
| **`workspaces`, `users`** | `slug`, `retention_days`, `citext` email, `avatar_url` | name only, plain `text` email | Add when needed |
| **API paths** | `/api/v1/auth/...`, `/api/v1/workspaces/...` | Auth, workspace, and draft routes use their original paths. Publishing, trigger setup, runs, credentials, and the node catalog use `/api/v1`. Public deliveries use `/hooks/:webhookToken`. | Migrate the remaining routes to `/api/v1`. |
| **Env variables** | `JWT_SECRET` | `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Update `architecture.md` section 13.3 |
| **PostgreSQL version** | 16 | local Compose uses `pgvector/pgvector:pg17`, port 5433 | Decide on one version for production |
| **Web node list** | one source (`@traceai/nodes`) | `apps/web/src/lib/node-catalog.ts` still keeps its own copy | Make the palette read from `@traceai/nodes` |
| **Save validation** | full validation on save and publish | Draft save checks shape and size. Publish compiles and validates the graph. | Full draft-save validation is planned. |

---

## 12. Conventions

### Git
- Conventional commits: `feat(web): ...`, `fix(api): ...`, `test(nodes): ...`, `chore: ...`, `docs: ...`.
- `main` is always deployable. Design docs ask for feature branches and pull requests even when working solo. Today work is committed directly to `main` in small commits.

### Quality gates before every commit
```bash
pnpm --filter '<package>' typecheck      # or: pnpm --filter '@traceai/web' exec tsc --noEmit
pnpm lint
pnpm --filter '<package>' test
```
CI runs a frozen dependency install, lint, type checks, and the web build on pushes to `main` and on pull requests. See the [README setup steps](../../README.md#1-install-dependencies) for how to update the workspace lockfile.

### Code rules
- TypeScript strict. **No `any`** (ESLint rejects it). Use `Record<string, unknown>` or a real type.
- Every node is a schema plus an executor behind one shared interface.
- Validation logic that both web and API need lives in `packages/nodes`, not in an app.
- Never let observability code fail or slow a run.

### Definition of done (from `workflow.md` D5)
Requirement IDs referenced, tests added, traces and metrics for new execution paths, docs updated when flows change, a demo GIF for UI changes.

---

## 13. Local development

Prerequisites: Node.js 22.15 or newer, pnpm, Docker Desktop (running).

Use Node.js 22.15 or later on the 22.x line, or Node.js 24, for the worker's packaged `isolated-vm` 6.2.0 binaries on Windows x64, Linux x64 or ARM64, and macOS ARM64. Other platforms or Node versions may require a native build. [isolated-vm requirements](https://github.com/laverdet/isolated-vm#requirements)

```bash
pnpm install
cp .env.example .env            # Windows: Copy-Item .env.example .env
pnpm infra:up                   # Postgres, Redis, ClickHouse, MinIO
pnpm db:migrate
pnpm --filter @traceai/db seed  # optional demo data

pnpm --filter '@traceai/api' dev    # http://localhost:4000
pnpm --filter '@traceai/web' dev    # http://localhost:3000
```

`apps/web/.env.local` needs `NEXT_PUBLIC_API_URL=http://localhost:4000`.

| Service | Local port |
|---|---|
| Web | 3000 |
| API | 4000 |
| PostgreSQL | 5433 |
| Redis | 6379 |
| ClickHouse | 8123 (HTTP), 9000 (native) |
| MinIO | 9001 (console), 9002 (S3) |

Common problems:
- **API returns 500 with `ECONNREFUSED` on 5433:** Docker or Postgres is not running.
- **Tests time out on the first run:** containers just started, the database is still waking up.
- **A migration fails with only `exit code 1`:** run the SQL by hand with `psql` to see the real error. Making a migration idempotent (`IF NOT EXISTS`) makes it safe to re-run.

---

## 14. Next steps

1. **Settle the differences in section 11**, at least the graph format, node type ids, and the `NodeResult`/`ExecContext` types.
2. **Dashboard and run inspection** (Task 121). The Dashboard charts runs, success rate, latency percentiles, estimated cost, and token usage. It also ranks nodes by failed steps, p95 step latency, and estimated LLM cost. The local benchmark checks that the 30-day queries meet the p95 target. See [Dashboard and Runs](./workflow.md#a6-monitor) and the [30-day Dashboard benchmark](./workflow.md#30-day-dashboard-benchmark). The run page links the canvas to its waterfall and collapsible span tree. Select a span to read its recorded content, tokens, estimated cost, and error. See [debugging a failed run](./workflow.md#a7-debug-a-failed-run-the-core-loop). The run trace API supplies timing, parent links, and the details for the selected span. See [API design](./architecture.md#9-api-design). The Runs page filters and paginates runs by workspace, including error text from ClickHouse. A published mock workflow verified the run, step, and LLM spans. See the [local trace check](./workflow.md#verify-a-workflow-trace-locally). The demo path still needs replay, evals, and gated publish.
   The roadmap records Task 121 as complete. During earlier local benchmark attempts, ClickHouse's query log confirmed daily and hourly projections were used, with minute rows limited to partial hours. Node cost rankings used a pre-aggregated snapshot built in five-day windows. The full benchmark ran on 1,555,200 spans within a 1.5 GiB ClickHouse limit. One run measured p95s below 1 second for the first three views, then hit a timed HTTP 503 in the model cost view. A rerun with three system log merges paused reached 370.6 ms p95 for all-workflows node cost ranking in the daily cost view and 1,052.7 ms for step latency ranking, then hit another timed HTTP 503 in the model cost view. ClickHouse logged heavy CPU waits on the timed-out reads, which each read at most 4,096 rows. The system log merges were restored afterward. Before the coarse projections, the first all-workflows view measured p95s of 1.51–3.81 seconds, and ClickHouse sampled about 580 MiB peak resident memory while seeding. The earlier standalone baseline on 388,800 spans recorded 18.99 seconds p95 for the all-workflows node cost ranking before the cost snapshot.
3. **Replay a single step.** Task 131 added `POST /api/v1/steps/:stepId/replay`. It creates a new run with one queued step, the pinned workflow version, and the saved step input. It stores optional config overrides and defaults to safe mode. The run details API shows the replay result. API tests verified access, defaults, and durable queuing when Redis dispatch fails. A worker test verified that the saved input and edited prompt produce a mock response and only the selected step runs. See [Step Replay Flow](./workflow.md#b14-step-replay-flow).

   Task 132 records whether a step saved its input. Replay keeps the copied snapshot across attempts. The API accepts a captured JSON `null` and returns `422` when a new step failed before saving any input. Older rows keep their previous behavior. API and worker tests verified captured nulls, missing snapshots, legacy rows, and replay using the saved value when the upstream output differs.

   Task 133 routes side-effect nodes through their registered `mock()` handlers in safe mode. HTTP returns a local fixture and LLM uses the mock provider. The worker rejects a side-effect node that has no handler pair. Unit tests covered mock selection and normal execution. Worker integration tests verified that replay still uses the saved input and mocked output.

   Task 134 added an integration test from the replay API through the worker. A plain HTTP POST and an email-provider HTTPS POST complete in default safe mode with zero transport calls. Turning safe mode off reaches the HTTPS stub once with the saved email payload. The email scenario uses an HTTP workflow node. See [Step Replay Flow](./workflow.md#b14-step-replay-flow).

   Task 135 added the **Replay step** panel to the run inspector. It accepts an LLM prompt override and a JSON object of config overrides. Safe mode starts on. After the API accepts the request, the panel links to the new run. A Playwright browser check with a mock API covered copying a recorded prompt, invalid JSON, a replay error, both safe-mode settings, and opening the result. See [Debug a failed run](./workflow.md#a7-debug-a-failed-run-the-core-loop).

   Task 136 added **Compare step outputs** to the replay run page. The API identifies the exact saved source step, so the comparison still works after a refresh. The replay output updates as the run finishes. API tests checked access and source details. A Playwright check with a mock API covered waiting, live success, failure, JSON `null`, source retry, and the narrow-screen layout. See [Step Replay Flow](./workflow.md#b14-step-replay-flow).

   Task 137 added **Apply change to draft** for successful replays with configuration overrides. It merges the saved fields into the matching node in the current draft. API tests checked concurrent applies, permission checks, a replaced draft node, and published version integrity. A Playwright check with a mock API covered conflict feedback, successful apply, and opening the updated draft. See [Debug a failed run](./workflow.md#a7-debug-a-failed-run-the-core-loop).

   Task 138 added **Replay from here** to the same panel. It starts a new run at the chosen step and copies the saved results needed by the downstream graph. The worker evaluates new branch results, and safe mode applies to every step that executes. Tests covered access checks, missing saved results, a changed branch, a join with a reused input, and a downstream HTTP mock. A Playwright check with a mock API covered the panel and opening the new run. See [Step Replay Flow](./workflow.md#b14-step-replay-flow).

   Task 139 added workspace-scoped CRUD for datasets and their items (D-08). A dataset can target a workflow in its own workspace. Items store JSON inputs, optional expected outputs, and tags. Local PostgreSQL tests verified pagination, access, cascading deletion, and the distinction between JSON `null` and an unset expectation. See [Build a Dataset](./workflow.md#a8-build-a-dataset).

   Task 140 added **Add to dataset** to finished runs and to failed steps with saved input (D-07). Migration `0024_dataset_actual_output` stores the recorded result separately from the optional expectation. The API copies source references and checks that every source belongs to the destination workspace. PostgreSQL tests covered permissions, output selection, and missing results. A Playwright check with a mock API covered creating the first dataset, loading more datasets, retrying a save, and saving from both run and step views. See [Build a Dataset](./workflow.md#a8-build-a-dataset).

   Task 141 added a workspace Datasets page, CSV and JSON import with field mapping and preview, and a manual item editor (D-08). The API validates imports and saves each batch together using the existing tables. Tests covered CSV quoting, JSON values, invalid batches, and workspace access. A Playwright check with a mock API covered dataset creation, both upload formats, manual edits, and clearing an expectation. See [Build a Dataset](./workflow.md#a8-build-a-dataset).

   Task 142 added `eval_runs` and `eval_results` in migration `0025_eval_runs_results` (D-09). An eval records a dataset and a pinned workflow version or node target. A result records one dataset item's outcome. PostgreSQL tests verified workspace and dataset references, duplicate prevention, and cleanup. See [Eval Run Flow](./workflow.md#b15-eval-run-flow).

   Task 143 added API endpoints to start and track dataset evaluations (D-09). Migration `0026_evaluation_execution` adds saved item inputs, expectations, and execution status. The scheduler locks each eval while starting runs up to its concurrency limit, and the worker runs in safe mode against the pinned version or node. Integration tests covered concurrent scheduler passes, recovery after a queue dispatch failure, and continuing after an item fails. See [Eval Run Flow](./workflow.md#b15-eval-run-flow).

   Task 144 added five deterministic scorers (D-10). The engine prepares exact, contains, regex, inline JSON Schema, and numeric checks and returns a score, pass flag, and reason for failures. The API checks scorer settings before queuing an evaluation. Unit tests covered JSON values, invalid settings, pattern and schema limits, and threshold boundaries. The dataset API tests verified that invalid settings create no eval. See [Eval Run Flow](./workflow.md#b15-eval-run-flow).

   Task 145 saves each finished item's scorer results, pass flag, execution cost, and latency in the existing `eval_results` columns (D-11). The evaluation status API returns those fields. Timing comes from the workflow run, and eval-mode executions record zero provider cost because billable calls are mocked. Tests covered pass and fail outcomes, JSON `null`, missing runs, and repeat scheduler passes. See [Eval Run Flow](./workflow.md#b15-eval-run-flow).

   Task 146 added the opt-in `llm_judge` scorer (D-10). It uses a model and rubric to return a score from 0 to 1 and a reason. Migration `0027_evaluation_judge_claim` lets the scheduler reserve an item before calling the provider and fail an expired attempt without another model call. Tests used a fake provider to verify score validation, timeouts, and concurrent scheduler passes. Real judging uses `TRACEAI_EVAL_JUDGE_OPENAI_API_KEY` in the scheduler environment. See [Eval Run Flow](./workflow.md#b15-eval-run-flow).

   Task 147 added evaluation reports (D-11). Dataset pages link to reports with per-item grades and workflow measurements. PostgreSQL calculates pass rate, mean score, recorded cost, and median runtime across the full evaluation. Tests verified that totals stay the same across pages and that item snapshots are workspace-scoped. A browser check with a mock API covered navigation, live progress, item expansion, pagination, and mobile layout. See [Eval Run Flow](./workflow.md#b15-eval-run-flow).

   Task 148 added evaluation comparison (D-11). Choose a baseline and candidate from the same dataset to see their totals and matched item results. Grade changes use pass/fail first, then the mean of the saved scores. Items with changed snapshots, different scorer settings, or missing grades show why they cannot be compared. A browser check with a mock API covered selection, live refresh, both saved outputs, pagination, and mobile layout. See [Eval Run Flow](./workflow.md#b15-eval-run-flow).

   Task 149 added the `publish_gates` table and workflow settings API (D-12). Members can read the gate, and workspace owners can save, disable, or remove it. Each gate stores a dataset from the same workspace, its scorers, and one absolute or relative rule. Migration `0028_publish_gates` and the integration tests verified storage, concurrent saves, access checks, and protection of referenced datasets. Task 150 connects these settings to publishing. See [Publish Gate Flow](./workflow.md#b16-publish-gate-flow).

   Task 150 connected publish gates to the existing evaluation scheduler (D-12). The editor starts an evaluation of an unnumbered candidate and follows up using its evaluation ID. Migration `0029_publish_gate_evaluation` stores the rule and baseline for that attempt. A passing candidate becomes the next published version. A blocked attempt keeps the current production version and links to the report. API tests covered threshold boundaries, duplicate requests, and stale settings and data. An integration test ran the real scheduler and worker and verified that the gated HTTP step made no outbound request. See [Publish Gate Flow](./workflow.md#b16-publish-gate-flow).

   Task 151 added `audit_logs` (PL-06). Workspace owners can read the initial owner membership, sensitive credential and API key changes, workflow publishes, gate settings changes, and gate evaluation starts and rejections. The API stores each entry with its action and keeps secrets and evaluation content out of the history. Migration `0030_workspace_audit_log` creates the table. Tests cover owner access, workspace isolation, pagination, and duplicate requests. See [Read the Workspace Audit Log](./workflow.md#b17-read-the-workspace-audit-log).

   Task 162 verified the [first template run](./workflow.md#a1-onboarding) in a new owner workspace in 14.3 seconds with Playwright and a warm local server. The empty list offers all three mock starters and blank creation. The editor uses the template slug to prefill editable test JSON. No seed or real credential is required.

   Task 163 updated the [repository README](../../README.md) with two Ticket triage GIFs, local setup, an architecture diagram and [benchmark results](../../README.md#benchmarks). The workspace README links to the same guide. The results include missed load targets and link to the saved measurements.

   Task 164 added [benchmark reproduction commands](./benchmarks/README.md#reproduce-the-measurements) for worker recovery, k6, span ingestion and dashboard reads. The offline check verifies saved results without starting services.

   Task 165 is open. The [single VPS setup](./workflow.md#single-vps-with-caddy-task-165) uses Compose and Caddy. A live deployment and HTTPS workflow check are pending.

   Task 160 added [three starter workflows](./workflow.md#starter-workflows) in @traceai/nodes. Use workflowTemplates and copy each graph for an independent draft. The webhook examples use ticket and question inputs. The daily schedule uses sample counts at 09:00 UTC. All three use the mock provider. Task 161 added [pnpm seed](./workflow.md#seed-the-local-demo) for the demo owner, three drafts, one encrypted mock credential and three Q&A checks. Set MASTER_KEY for encryption and TRACEAI_DEMO_PASSWORD to enable local login. Repeated seeds preserve existing drafts, passwords and dataset edits.

   Task 159 archived [Week 8 benchmark evidence and hardware](./benchmarks/README.md). Keep the failed thresholds and incomplete batches visible. The saved load reports can be checked against the timing CSVs and histogram snapshots. Span latency records contain aggregate percentiles only.

   Task 158 added [pnpm bench:ingest](./workflow.md#span-benchmark). The local writer persisted 2,179 spans/s, below the 10,000 sustained target. Trace p95 was 133.85 ms at 1M rows and 136.59 ms at 10M. Hourly run-count p95 was 38.36 ms and 76.64 ms respectively. The larger PRD 50M checkpoint remains untested.

   Task 156 added [k6 load scenarios](./workflow.md#k6-load-scenarios). Local smoke tests accepted seven manual runs and six webhook deliveries with zero dropped iterations. Task 157 measured both profiles. Both missed offered load. Steady scheduling p95 exceeded 500 ms. All 60 admitted webhooks drained in 28.749 s after load ended. See [measurements and limits](./workflow.md#measure-a-k6-batch-task-157).

   Task 154 measured 143 interrupted steps across 120 worker kills. All recovered. Median recovery took 488,493 ms and p95 took 736,228 ms. No completed step was lost or duplicated. Nine extra mock calls failed the check. Task 155 fixed mock replay and prioritized expired leases. The new batch passed with 2,000 calls and all 117 interrupted steps recovered. See [Check a saved crash batch](./workflow.md#check-a-saved-crash-batch).

   Task 153 added a SQL checker for saved crash batches. All 1,000 runs finished with exactly one success per step, but the checker flagged 11 repeated mock calls. See [Check a saved crash batch](./workflow.md#check-a-saved-crash-batch).

   Task 152 verified worker recovery under load (PRD §8.2). The benchmark ran 1,000 workflows with two local workers and replaced a randomly chosen worker 123 times at random 5–15 second intervals. All 4,000 steps succeeded and each had exactly one recorded success. See [Worker crash benchmark](./workflow.md#worker-crash-benchmark).

   Task 130 added the rerun endpoint. It starts a new run with the original saved workflow input and time limit, using the original version or a published version of the same workflow. API tests verified the saved snapshot, version restrictions, and that queued steps survive a dispatch failure. See [Debug a failed run](./workflow.md#a7-debug-a-failed-run-the-core-loop).

   Task 128 centers the failed node and opens the exact attempt with its error, input, saved configuration, and recorded prompt when available. The inspector also works for older runs with a step list. Task 129 adds plain-language hints for invalid JSON, HTTP 401, HTTP 429, and timeouts in the inspector and trace details. The saved error remains visible.

   Task 127 deferred Dashboard rankings until they come into view and mounts chart data tables when opened. The Dashboard shows the UTC window end, updates it when filters change, and lets users retry loading the workflow list. The production browser check made eight initial metrics requests and three more on scroll. See [Dashboard and Runs](./workflow.md#a6-monitor).

   Task 125 added private metrics for step execution, queue health, reconciler repairs, trace ingestion, and ClickHouse writes. Task 126 added the optional Docker Compose monitoring profile and the 11-panel Grafana dashboard. Local smoke tests verified all four scrape targets and all 13 panel queries with generated samples. See [Viewing platform health in Grafana](./workflow.md#viewing-platform-health-in-grafana).

   Workflow alerts evaluate production metrics every 60 seconds and record firing and resolved events. Task 124 added Slack notifications using encrypted workspace credentials, firing cooldowns, and links to filtered Runs. PostgreSQL and mocked webhook tests verified delivery, cooldown, and recovery. See [Alert Evaluation Flow](./workflow.md#b13-alert-evaluation-flow).
4. **Finish the CI gap:** run the API integration tests in GitHub Actions (needs a Postgres service and migrations).

---

## 15. Document index

| Document | Read it for |
|---|---|
| [`prd.md`](./prd.md) | Problem, personas, glossary, requirement IDs (B-, E-, O-, D-, PL-), user stories, NFR targets, risks |
| [`architecture.md`](./architecture.md) | Services, tech stack, data model, Redis usage, engine design, API list, security, deployment, failure modes, ADRs, benchmark plan |
| [`workflow.md`](./workflow.md) | User journeys, run and step state machines, `advance()`, retry, crash recovery, tracing pipeline, replay, evals, development workflow |
| [Numbered roadmap](./traceai-roadmap-numbered%20.md) | Implementation tasks in order |
| `context.md` (this file) | The shortest accurate picture of the project and its current state |
