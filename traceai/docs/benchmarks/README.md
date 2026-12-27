# Week 8 local benchmark evidence

Task 159 preserves the results from Tasks 152–158. Each scenario below has its own load, clock and pass criteria. The linked setup instructions cover [worker crashes](../workflow.md#worker-crash-benchmark), [k6](../workflow.md#k6-load-scenarios) and [OTLP](../workflow.md#span-benchmark).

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
