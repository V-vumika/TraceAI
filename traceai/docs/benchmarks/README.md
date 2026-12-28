# Week 8 local benchmark evidence

Task 159 preserves the results from Tasks 152–158. Each scenario below has its own load, clock and pass criteria. The linked setup instructions cover [worker crashes](../workflow.md#worker-crash-benchmark), [k6](../workflow.md#k6-load-scenarios) and [OTLP](../workflow.md#span-benchmark).

## Reproduce the measurements

Run PowerShell from `traceai/` after [installing dependencies](../../../README.md#1-install-dependencies). Use Docker Desktop and run one workload at a time. Use a fresh checkout with no local `.env` for these examples. The migration tool gives that file priority over shell settings. Keep the regular app stopped. Random crashes and machine load change the timings.

### PostgreSQL and Redis for crashes or k6

Start a fresh pair for each batch. Use free ports and unused container names. Wait for both readiness checks to succeed.

```powershell
docker run --rm -d --name tour-pg -p 127.0.0.1:55432:5432 -e POSTGRES_USER=traceai -e POSTGRES_PASSWORD=traceai -e POSTGRES_DB=traceai pgvector/pgvector:pg17
docker run --rm -d --name tour-redis -p 127.0.0.1:56379:6379 redis:7-alpine
docker exec tour-pg pg_isready -U traceai -d traceai
docker exec tour-redis redis-cli ping
```

Run this block in **each** service and report terminal. The secrets are disposable and only the API uses them.

```powershell
$env:DATABASE_URL = 'postgresql://traceai:traceai@127.0.0.1:55432/traceai'
$env:POSTGRES_PORT = '55432'
$env:REDIS_URL = 'redis://127.0.0.1:56379/15'
$env:JWT_ACCESS_SECRET = [guid]::NewGuid().ToString('N')
$env:JWT_REFRESH_SECRET = [guid]::NewGuid().ToString('N')
$env:OTEL_SDK_DISABLED = 'true'
```

Run `pnpm db:migrate` once. Keep the containers until you have saved the report. After stopping the benchmark services, `docker stop tour-pg tour-redis` removes these temporary containers and their data. Close the terminals to clear the settings.

### Worker recovery (Task 155)

The runner starts its own API, scheduler and workers. Match the recorded two-worker batch with these settings.

```powershell
$env:TRACEAI_CHAOS_WORKERS = '2'
$env:TRACEAI_CHAOS_RUNS = '1000'
pnpm bench:worker-crashes
pnpm bench:check-crashes
```

The second command checks the retained database again. Expect 1,000 finished runs, 4,000 successful step writes, 2,000 mock calls and zero unresolved interruptions. Compare [recovery times](#worker-crashes) separately. The runner does not recreate the bugs in older batches.

### Load and completion (Tasks 156–157)

Use the PostgreSQL and Redis setup above. In three separate terminals start one service each. Keep the same worker running through both metrics snapshots.

```powershell
pnpm --filter @traceai/api exec tsx src/server.ts
pnpm --filter @traceai/scheduler start
pnpm --filter @traceai/worker exec node --import tsx --import ../../bench/k6/mock-latency.cjs src/main.ts
```

In a fourth terminal with the same settings and local k6 installed, choose **one** command between the snapshots. Use a fresh batch for each profile. Wait for the API on port 4000 and worker metrics on 9401. Keep the k6 exit code even if the report succeeds.

```powershell
$metrics = 'http://127.0.0.1:9401/metrics'
(Invoke-WebRequest -UseBasicParsing $metrics).Content | Set-Content -Encoding ascii before.prom
$profile = Read-Host 'Choose smoke, steady or webhook'
switch ($profile) {
  'smoke'   { k6 run -e TRACEAI_K6_SMOKE=1 bench/k6/runs_burst.js }
  'steady'  { k6 run bench/k6/runs_burst.js }
  'webhook' { k6 run bench/k6/webhook_spike.js }
  default   { throw 'Unknown load profile' }
}
$loadExit = $LASTEXITCODE
```

Copy the workflow ID, `accepted_runs` count and `Load ended at` timestamp from that run. Once all accepted runs finish, or at a chosen cutoff, capture the second snapshot in the same terminal.

```powershell
$workflow = Read-Host 'Published benchmark workflow ID'
$accepted = Read-Host 'accepted_runs count'
$end = Read-Host 'Load end in UTC including Z'
(Invoke-WebRequest -UseBasicParsing $metrics).Content | Set-Content -Encoding ascii after.prom
$cutoff = [DateTime]::UtcNow.ToString('o')
pnpm bench:load-report $workflow $accepted $end before.prom after.prom $cutoff
Write-Output "k6 exit code $loadExit"
```

Exit 1 with unfinished runs means the report is partial. Compare the [saved reports](#load-tests) and [measurement rules](../workflow.md#measure-a-k6-batch-task-157). Save both snapshots outside this directory before repeating.

### Spans and reads (Task 158)

Use the default local ClickHouse settings and an unused Redis port. Wait for ClickHouse to respond and Redis to return PONG. Use a fresh Redis container for every invocation.

```powershell
docker compose up -d clickhouse
docker compose exec clickhouse clickhouse-client --user traceai --password traceai --query "SELECT 1"
docker run --rm -d --name tour-spans -p 127.0.0.1:61548:6379 redis:7-alpine redis-server --appendonly no --maxmemory 96mb --maxmemory-policy noeviction
docker exec tour-spans redis-cli ping
$env:TRACEAI_BENCH_REDIS_URL = 'redis://127.0.0.1:61548/15'
pnpm bench:ingest
docker stop tour-spans
```

For smoke, replace the benchmark command with `pnpm bench:ingest --smoke`. Compare the three JSON lines with the [saved records](#span-ingestion-and-reads). The first measures intake and persistence. The other two time reads on separate fixtures.

### 30-day dashboard (Task 121)

With the same ClickHouse service ready and other workloads stopped, run `pnpm bench:dashboard`. This separate test loads 1,555,200 spans and times both dashboard views. Check that every query has p95 below 1,000 ms. See the [fixture and warm-up rules](../workflow.md#30-day-dashboard-benchmark). Run `docker compose stop clickhouse` when finished if you started it for these tests.

### Check saved results without Docker

Run this from `traceai/` to check the saved recovery percentiles, load totals and full query checkpoints. It needs only Node.js. It checks the published numbers without generating traffic.

```powershell
@'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const root = 'docs/benchmarks/'
const read = file => fs.readFileSync(root + file, 'utf8').trim()
const times = JSON.parse(read('chaos/155-recovery-ms.json')).sort((a, b) => a - b)
const recovery = JSON.parse(read('chaos/155.json')).checks.recovery
assert.equal(times.length, recovery.recovered_steps)
for (const p of [50, 95]) {
  const index = (times.length - 1) * p / 100
  const low = Math.floor(index)
  const ms = times[low] + (times[Math.ceil(index)] - times[low]) * (index - low)
  assert.equal(Math.round(ms), recovery['recovery_p' + p + '_ms'])
}
for (const [name, runs, completed] of [['smoke', 6, 6], ['webhook_spike', 60, 60], ['runs_burst', 554, 0]]) {
  const report = JSON.parse(read('k6/' + name + '.json'))
  assert.deepEqual([report.runs, report.completed, report.unfinished], [runs, completed, runs - completed])
}
const [intake, ...queries] = read('ingest/full.jsonl').split(/\r?\n/).map(JSON.parse)
assert.equal(intake.persistedPerSec, 2179)
assert.deepEqual(queries.map(q => [q.rows, q.trace.p95Ms, q.dashboard.p95Ms]),
  [[1000000, 133.85, 38.36], [10000000, 136.59, 76.64]])
console.log('Saved benchmark checks passed')
'@ | node -
```

## Hardware and scope

| Item | Local measurement |
| --- | --- |
| CPU | AMD Ryzen 3 2200U with Radeon Vega Mobile Gfx, 4 logical processors |
| RAM | 3,732 MiB visible to Node |
| OS | Windows x64, build 10.0.19045 |
| Runtime | Node.js v24.14.0 |
| Placement | Load generator and services on one laptop. Docker Desktop hosted the local data stores and k6. |

Task 158 recorded the CPU, usable RAM and Node version. Task 159 confirmed them with Node's OS module and recorded the current OS build and processor count. These are host figures. Per-run CPU utilization, disk model and Docker memory peaks were not captured. Read each batch independently.

## Worker crashes

Each batch used two local workers, 1,000 workflows, four steps per workflow and random 5–15 second kill delays. Run `pnpm bench:worker-crashes` with fresh local test services. For a retained database, `pnpm bench:check-crashes` repeats the SQL check. Both commands require the [disposable fixture settings](../workflow.md#worker-crash-benchmark).

| Task | Result | Extra provider calls | Recovery p50 / p95 (ms) | Evidence |
| --- | --- | ---: | ---: | --- |
| 152 | Original success-write check passed | Unknown | Unavailable | [Report](chaos/152.json) · [123 kills](chaos/152.csv) |
| 153 | SQL check failed after counter export was repaired | 11 | Unavailable | [Report](chaos/153.json) · [199 kills](chaos/153.csv) |
| 154 | SQL check failed | 9 | 488,493 / 736,228 | [Report](chaos/154.json) · [120 kills](chaos/154.csv) · [143 timings](chaos/154-recovery-ms.json) |
| 155 | Passed after replay and lease fixes | 0 | 63,121 / 116,474 | [Report](chaos/155.json) · [132 kills](chaos/155.csv) · [117 timings](chaos/155-recovery-ms.json) |

The CSVs preserve the crash index, elapsed seconds and planned delay from the original logs. Process IDs and shell output were omitted. The workload objects come from the runner. Task 152's checks come from its original log. For 153–155 the checker reread the matching local PostgreSQL fixtures in read-only mode. All four batches recorded 4,000 successful steps. Mock outputs count validated results. Mock calls count provider executions.

Recovery arrays contain one duration in milliseconds per interrupted step, ordered by kill time and step ID. A kill can interrupt multiple steps or none. The SQL measures time from the kill request until a later claim writes success. Sort the arrays and interpolate at `(length - 1) * p`, then round to milliseconds to verify the reported percentiles.

## Load tests

One worker ran with a 200 ms mock delay. The steady profile requested 1,000 runs/minute and hit the 40-VU limit. The webhook burst requested 500 requests/second at peak. **Both full profiles failed their arrival thresholds.** The webhook accepted 60 and throttled 125. Dropped iterations never reached the API. The corrected steady fixture reads the ticket only at the first mock. The earlier broken graph is excluded.

| Batch | k6 output | Step timings | Report | Histogram start → end |
| --- | --- | --- | --- | --- |
| Six-run smoke | Console log overwritten | [CSV](k6/smoke.csv) | [JSON](k6/smoke.json) | [Zero baseline](k6/empty.prom) → [before](k6/before.prom) |
| Webhook | [Summary](k6/webhook_spike.txt) | [CSV](k6/webhook_spike.csv) | [JSON](k6/webhook_spike.json) | [before](k6/before.prom) → [after](k6/after.prom) |
| Steady | [Summary](k6/runs_burst.txt) | [CSV](k6/runs_burst.csv) | [JSON](k6/runs_burst.json) | [after](k6/after.prom) → [steady](k6/steady.prom) |

The text files preserve the k6 threshold and metric sections, including failures, with shell output removed and line endings and trailing whitespace normalized. The snapshots contain the scheduling histogram used in the calculation. The smoke baseline was derived from the fresh worker's empty histogram. PostgreSQL supplied step times in Unix milliseconds. IDs are local run numbers within each CSV. Blank timestamps are null. The CSVs include the inline trigger and queued work, omitting pending nodes that never entered the queue. No customer payloads or webhook paths are included.

The JSON reports were regenerated from the saved database and snapshots with `pnpm bench:load-report`. UTC load ends were 2026-12-26 at approximately 17:45:34 for smoke, 17:47:16.697 for webhook and 17:51:57.533 for steady. The smoke end time was supplied as an estimate during offline replay, so smoke drain time is approximate. The steady cutoff was 17:54:37.739 UTC. No steady workflow had finished at that point. Null run latency and drain time preserve the incomplete result. The report exits 1 in this case. The histogram gives percentile upper bounds only.

## Span ingestion and reads

[Full console records](ingest/full.jsonl) and [smoke console records](ingest/smoke.jsonl) preserve the JSON values transcribed from Task 158. Each first line measures OTLP intake through Redis and ClickHouse. The following lines measure trace lookup and hourly dashboard run counts on independently seeded tables. The full run persisted **2,179 spans/sec**, below the 10,000 target. Trace p95 was 133.85 ms at 1M rows and 136.59 ms at 10M.

Run `pnpm bench:ingest` or `pnpm bench:ingest --smoke` with a fresh Redis database per invocation. Task 158 emitted aggregate percentiles only. Individual query samples were never logged. The nearest-rank p99 is the slowest of 20 timed reads. The separate 50M PRD checkpoint remains open.
