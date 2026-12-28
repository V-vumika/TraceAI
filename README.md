# TraceAI

**Build AI workflows on a canvas and see why each run took the path it did.** Connect triggers, model calls and conditions, then inspect each step’s input, output, timing and errors. Replay a step with a different input, save the case to a dataset and test your changes before publishing.

[Quick start](#quick-start) · [Architecture](#architecture) · [Benchmarks](#benchmarks) · [Developer guide](traceai/docs/workflow.md)

## Try ticket triage

A customer reports that checkout crashes when they apply a coupon. **Ticket triage** classifies the ticket, checks whether it’s a bug, and drafts an issue for engineering. The built-in mock model keeps this example local. You don’t need an API key.

| 1. Choose a starter and review the sample ticket | 2. Inspect the result |
| :--- | :--- |
| ![Workflows shows three starters. Choosing Ticket triage opens a test dialog with a checkout crash report.](traceai/docs/first-run/choose-template.gif) | ![The run succeeds. The bug branch drafts an issue and the reply branch is skipped.](traceai/docs/first-run/inspect-run.gif) |
| [Template picker](traceai/docs/first-run/starters.png) · [Test input](traceai/docs/first-run/sample.png) | [Full run graph](traceai/docs/first-run/success.png) |

Try the other branch with `{"ticket":"Please refund my invoice"}`. The workflow prepares a support reply for review. You can also start with the **Q&A bot** or **Daily report**. [See all three templates and their inputs](traceai/docs/workflow.md#starter-workflows).

## Quick start

You need **Node.js 22 LTS** (the CI version), **pnpm** and **Docker Compose v2**. Start Docker, then open a terminal at the repository root. The workspace is in **`traceai/`**.

### 1. Install dependencies

```sh
cd traceai
pnpm install --frozen-lockfile
```

Run the remaining commands from `traceai/`. The [workspace manifest](traceai/package.json) pins pnpm. After changing dependencies, run `pnpm install` here and commit the updated `pnpm-lock.yaml` alongside the package changes.

### 2. Configure local authentication

For a fresh clone, copy [the example settings](traceai/.env.example) to `.env` and generate two independent secrets. The first command refuses to overwrite an existing `.env`.

```sh
node -e "const fs = require('node:fs'); fs.copyFileSync('.env.example', '.env', fs.constants.COPYFILE_EXCL)"
node -e "const key = () => require('node:crypto').randomBytes(32).toString('hex'); require('node:fs').appendFileSync('.env', '\nJWT_ACCESS_SECRET=' + key() + '\nJWT_REFRESH_SECRET=' + key() + '\n')"
```

If you already have a `.env`, keep your existing values. Check that `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` are distinct and at least 32 characters each. Keep secrets out of Git. The defaults use PostgreSQL on 5432, Redis on 6379, the API on 4000 and the web app on 3000.

### 3. Start the data services

```sh
docker compose up -d postgres redis
docker compose exec postgres pg_isready -U traceai -d traceai
docker compose exec redis redis-cli ping
pnpm db:migrate
```

Wait for **accepting connections** and **PONG** before migrating. If port 5432 is busy, change both `POSTGRES_PORT` and the port in `DATABASE_URL` before starting Compose. Use the same host name in the browser and configuration so login cookies work.

### 4. Run the app

From `traceai/`, run each command in its own terminal. The API accepts requests, the worker executes the nodes, and the web app shows the result.

```sh
pnpm --filter @traceai/api dev
```

```sh
pnpm --filter @traceai/worker start
```

```sh
pnpm --filter @traceai/web dev
```

Open [Sign up](http://localhost:3000/signup), create an account and log in. In the new workspace choose **Use Ticket triage → Test run → Start test run**. Look for **Succeeded** and one skipped branch. The draft stays unpublished. [First-run walkthrough and timing](traceai/docs/workflow.md#a1-onboarding)

- **Stuck on Queued?** Check that the worker is running and shares the API’s PostgreSQL and Redis settings.
- **Using different ports?** Set `WEB_ORIGIN` in `.env` to the browser origin and `NEXT_PUBLIC_API_URL` in `apps/web/.env.local` to the API origin. Restart both apps.
- **Want preloaded data?** [Seed a disposable demo workspace](traceai/docs/workflow.md#seed-the-local-demo) with `pnpm seed`. It requires a shared `MASTER_KEY`. The first run above works without seeding.

Stop the app terminals with Ctrl+C, then run `docker compose stop postgres redis` to keep the local data.

## Architecture

```mermaid
flowchart LR
  Web["Next.js canvas"] -->|HTTP| API["Fastify API"]
  API -->|WebSocket updates| Web
  API -->|Save run| PG[(PostgreSQL)]
  API -->|Queue after commit| Jobs["BullMQ on Redis"]
  Jobs --> Worker["Step worker"]
  Worker -->|Record progress| PG
  Worker -->|Queue next steps| Jobs
  Worker -->|Run events| API
  Scheduler["Scheduler"] -->|Check leases and schedules| PG
  Scheduler -->|Enqueue due work| Jobs
  Worker -.->|OTLP| Ingest["Trace ingest"]
  Ingest --> Stream["Redis Streams"]
  Stream --> Writer["Trace writer"]
  Writer --> CH[(ClickHouse)]
  API -->|Read traces and metrics| CH
```

PostgreSQL holds the workflow version and execution state. Workers claim steps with leases. When a worker dies, the scheduler can requeue interrupted work. A provider can still receive a retry after a crash, so use idempotency keys for external writes.

For scheduled triggers and lease repair, start `pnpm --filter @traceai/scheduler start`. For [trace analytics](traceai/docs/workflow.md#verify-a-workflow-trace-locally), add ClickHouse, configure OTLP and start the ingest service and trace writer. [Architecture and data contracts](traceai/docs/architecture.md) · [Service setup](traceai/docs/workflow.md)

## Benchmarks

These tests ran on one Windows laptop with four logical processors and 3,732 MiB of usable RAM. Each row describes a separate workload. [Hardware, commands and saved evidence](traceai/docs/benchmarks/README.md)

| Test | What happened |
| --- | --- |
| [Worker crashes](traceai/docs/benchmarks/chaos/155.json) | Two workers were killed and replaced 132 times across 1,000 workflows. All 117 interrupted steps recovered. There were zero lost or duplicate successful writes across 4,000 steps. Recovery p95 was 116.5 s. |
| [Steady load](traceai/docs/benchmarks/k6/runs_burst.json) | **Missed 1,000 runs/min.** The API accepted 554 runs. All 554 were unfinished at the 221 s cutoff. [k6 dropped 447 iterations](traceai/docs/benchmarks/k6/runs_burst.txt). |
| [Webhook spike](traceai/docs/benchmarks/k6/webhook_spike.txt) | **Missed the 500 requests/s peak.** The API accepted 60 requests and throttled 125. k6 dropped 2,814 iterations before they reached the API. [All 60 accepted runs finished](traceai/docs/benchmarks/k6/webhook_spike.json). |
| [Span ingestion](traceai/docs/benchmarks/ingest/full.jsonl) | The API accepted 4,405 spans/s. The writer persisted **2,179 spans/s** over 100,000 spans, below the 10,000 spans/s target. |
| [Trace and dashboard reads](traceai/docs/benchmarks/ingest/full.jsonl) | At 10 million rows, p95 was **136.59 ms** for a single trace and **76.64 ms** for hourly run counts. Each query had 20 timed samples after warm-up. |

The query tests used separate ClickHouse fixtures. Their timings exclude the browser and page rendering. The 50-million-row checkpoint is still open. [Benchmark procedures](traceai/docs/workflow.md#span-benchmark) · [Project roadmap](traceai/docs/traceai-roadmap-numbered%20.md)

## More resources

- [Product requirements](traceai/docs/prd.md) and [implementation status](traceai/docs/context.md)
- [Local verification and development flows](traceai/docs/workflow.md)

## License

To be decided.
