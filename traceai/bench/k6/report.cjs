const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');

function percentiles(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  function at(p) {
    const rank = (sorted.length - 1) * p;
    const lo = Math.floor(rank);
    return Math.round(sorted[lo] + (sorted[Math.ceil(rank)] - sorted[lo]) * (rank - lo));
  }
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

// Keep the histogram bounds: a bucket cannot tell us the exact percentile.
function scheduling(before, after) {
  function buckets(snapshot) {
    const result = new Map();
    for (const line of snapshot.split(/\r?\n/)) {
      const match = /^engine_scheduling_latency_seconds_bucket\{le="([^"]+)"\} (\d+)$/.exec(line);
      if (match) result.set(match[1] === '+Inf' ? Infinity : Number(match[1]), Number(match[2]));
    }
    assert.ok(result.has(Infinity), 'Missing scheduling histogram');
    return result;
  }
  const start = buckets(before);
  const end = buckets(after);
  assert.equal(start.size, end.size, 'Different bucket sets');
  let previous = 0;
  const counts = [];
  for (const [bound, value] of [...end].sort(([a], [b]) => a - b)) {
    const count = value - start.get(bound);
    assert.ok(count >= previous, 'Worker reset or inconsistent snapshot');
    counts.push({ bound, count });
    previous = count;
  }
  if (!previous) return { samples: 0, upperMs: null };
  const upper = counts.map(({ bound }) => (bound === Infinity ? null : Math.round(bound * 1000)));
  const quantile = (p) => upper[counts.findIndex(({ count }) => count >= previous * p)];
  return {
    samples: previous,
    upperMs: { p50: quantile(0.5), p95: quantile(0.95), p99: quantile(0.99) },
  };
}

function summarize(rows, accepted, loadEnd, overhead, cutoff) {
  assert.ok(
    Number.isSafeInteger(accepted) && accepted > 0 && Number.isFinite(loadEnd),
    'Supply accepted_runs and the k6 end timestamp',
  );
  const runs = new Map();
  const waits = [];
  const queue = [];
  const concurrent = [];
  let succeeded = 0;
  let steps = 0;
  for (const row of rows) {
    const { id, created, finished, status, queued, started, done, step_status } = row;
    if (!runs.has(id)) {
      runs.set(id, { created, finished, status });
      concurrent.push([created, 1]);
      if (finished !== null) concurrent.push([finished, -1]);
    }
    if (cutoff !== undefined && (done === null || done > cutoff)) {
      if (queued !== null && queued <= cutoff)
        queue.push([queued, 1], [Math.min(started ?? cutoff, cutoff), -1]);
      continue;
    }
    assert.equal(
      step_status,
      'succeeded',
      'Incomplete or failed step. Wait for drain and inspect failures.',
    );
    if (row.node_id === 'n0') continue; // The API completes the trigger inline.
    assert.ok(
      queued !== null && started !== null && done !== null && started >= queued && done >= started,
      'Missing or reversed worker timing',
    );
    waits.push(started - queued);
    queue.push([queued, 1], [started, -1]);
    steps++;
  }
  assert.equal(runs.size, accepted, 'The workflow must match the k6 accepted count');
  const latencies = [];
  let first = Infinity;
  let last = -Infinity;
  for (const run of runs.values()) {
    first = Math.min(first, run.created);
    if (cutoff !== undefined && (run.finished === null || run.finished > cutoff)) continue;
    assert.ok(
      run.status === 'succeeded' && run.finished !== null && run.finished >= run.created,
      'Run failed or still active',
    );
    latencies.push(run.finished - run.created);
    last = Math.max(last, run.finished);
    succeeded++;
  }
  const partial = succeeded < accepted;
  if (partial) last = cutoff;
  assert.ok(
    last > first && steps > 0 && loadEnd >= first,
    'Empty execution window or invalid load end',
  );
  if (!partial)
    assert.equal(
      overhead.samples,
      steps - accepted,
      'Unexpected scheduling sample count. Use an isolated worker and fresh snapshots.',
    );
  function peak(events) {
    let current = 0;
    let max = 0;
    for (const [, delta] of events.sort(([a, x], [b, y]) => a - b || x - y)) {
      current += delta;
      max = Math.max(current, max);
    }
    return max;
  }
  return {
    runs: accepted,
    completed: succeeded,
    unfinished: accepted - succeeded,
    workerSteps: steps,
    peakActiveRuns: peak(concurrent),
    runLatencyMs: partial ? null : percentiles(latencies),
    queueWaitMs: percentiles(waits),
    windowSeconds: Number(((last - first) / 1000).toFixed(3)),
    stepsPerSecond: Number(((steps * 1000) / (last - first)).toFixed(2)),
    peakQueuedSteps: peak(queue),
    drainMs: partial ? null : Math.max(0, Math.round(last - loadEnd)),
    scheduling: overhead,
  };
}

async function main() {
  const [workflow, accepted, end, before, after, asOf] = process.argv.slice(2);
  assert.ok(
    workflow && accepted && end && before && after,
    'Usage: pnpm bench:load-report WORKFLOW_ID ACCEPTED END_ISO BEFORE.prom AFTER.prom',
  );
  const overhead = scheduling(readFileSync(before, 'utf8'), readFileSync(after, 'utf8'));
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname),
    'Use a local test database',
  );
  const postgres = createRequire(resolve(__dirname, '../../packages/db/package.json'))('postgres');
  const sql = postgres(url.href, { max: 1 });
  try {
    const rows = await sql`
      select r.id,r.status,s.node_id,s.status as step_status,
        extract(epoch from r.created_at)*1000 as created,
        extract(epoch from r.finished_at)*1000 as finished,
        extract(epoch from s.queued_at)*1000 as queued,
        extract(epoch from s.started_at)*1000 as started,
        extract(epoch from s.finished_at)*1000 as done
      from workflow_runs r left join step_runs s on s.run_id=r.id
      where r.workflow_id=${workflow}::uuid
    `;
    const samples = rows.map((row) => ({
      ...row,
      ...Object.fromEntries(
        ['created', 'finished', 'queued', 'started', 'done'].map((key) => [
          key,
          row[key] === null ? null : Number(row[key]),
        ]),
      ),
    }));
    const cutoff = asOf ? Date.parse(asOf) : undefined;
    if (asOf) assert.ok(cutoff >= Date.parse(end), 'Snapshot must follow load end');
    const report = summarize(samples, Number(accepted), Date.parse(end), overhead, cutoff);
    console.log(JSON.stringify(report, null, 2));
    if (report.unfinished) process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

module.exports = { scheduling, summarize };
if (require.main === module)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
