const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ingest } = require('./otlp.cjs');
const root = resolve(__dirname, '../..');
const api = createRequire(resolve(root, 'apps/api/package.json'));
const { createRunTraceReader } = api('./src/run-trace.ts');
const { createClickHouseMetricsReader } = api('./src/metrics.ts');
const endpoint = process.env.CLICKHOUSE_URL || 'http://127.0.0.1:8123';
const user = process.env.CLICKHOUSE_USER || 'traceai';
const password = process.env.CLICKHOUSE_PASSWORD ?? (user === 'traceai' ? 'traceai' : '');
const database = 'traceai_spans_bench_' + randomUUID().replaceAll('-', '');
const connection = { endpoint, user, password, database };
const workspace = randomUUID();
const workflow = randomUUID();
const url = new URL(endpoint);
url.searchParams.set('wait_end_of_query', '1');
url.searchParams.set('max_threads', '1');

async function execute(body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'X-ClickHouse-User': user, 'X-ClickHouse-Key': password },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(120000),
  });
  const result = (await response.text()).trim();
  if (!response.ok) throw Error(result.slice(0, 360));
  return result;
}

function traceScope(n) {
  const traceId = n.toString(16).padStart(32, '0');
  const runId = traceId.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
  return { workspaceId: workspace, workflowId: workflow, runId, traceId };
}

async function seed(offset, count, from) {
  // Keep complete traces together. Both checkpoints use 12 runs per second.
  const result = await execute(`INSERT INTO ${database}.spans
  (workspace_id, workflow_id, run_id, trace_id, span_id, parent_span_id, node_id, node_type,
   span_kind, name, status, start_time, end_time, duration_ms, attempt, mode)
  WITH number + ${offset} AS idx, intDiv(idx,10)+1 AS run_no, idx%10 AS pos,
       lower(leftPad(hex(run_no),32,'0')) AS trace,
       fromUnixTimestamp64Milli(${from},'UTC') + toIntervalSecond(intDiv(run_no-1,12)) + toIntervalMillisecond(pos*20) AS ts,
       if(pos=0,200,20) AS latency
  SELECT toUUID('${workspace}'),toUUID('${workflow}'),toUUID(concat(
    substring(trace,1,8),'-',substring(trace,9,4),'-',substring(trace,13,4),'-',substring(trace,17,4),'-',substring(trace,21))),
    trace,lower(leftPad(hex(idx+1),16,'0')),if(pos=0,NULL,lower(leftPad(hex(idx-pos+1),16,'0'))),
    if(pos=0,'',concat('node-',toString(pos))),if(pos=0,'','llm'),if(pos=0,'run','step'),
    if(pos=0,'workflow.run','workflow.step'),if(run_no%20=0,'error','ok'),ts,ts+toIntervalMillisecond(latency),
    toFloat64(latency),1,'production' FROM numbers(${count})
    SETTINGS max_insert_threads=1,max_block_size=10000,max_insert_block_size=10000`);
  assert.equal(result, '');
}

async function measure(rows, from) {
  const count = Number(await execute(`SELECT count() FROM ${database}.spans`));
  assert.equal(count, rows);
  const readTrace = createRunTraceReader(connection);
  const metrics = createClickHouseMetricsReader(connection);
  const runs = rows / 10;
  const query = {
    from: new Date(from).toISOString(),
    to: new Date(from + 86400000).toISOString(),
    metric: 'runs',
    groupBy: 'hour',
    mode: 'production',
  };
  const timings = { trace: [], dashboard: [] };
  for (let i = 0; i <= 20; i++) {
    const scope = traceScope(1 + Math.floor(((i + 0.5) * runs) / 21));
    const start = performance.now();
    const trace = await readTrace(scope);
    const middle = performance.now();
    assert.equal(trace.length, 10);
    const points = await metrics(workspace, query);
    const end = performance.now();
    assert.equal(
      points.reduce((sum, p) => sum + Number(p.value), 0),
      runs,
    );
    if (i) {
      timings.trace.push(middle - start);
      timings.dashboard.push(end - middle);
    }
  }
  const results = { rows };
  for (const [name, times] of Object.entries(timings)) {
    times.sort((a, b) => a - b);
    const ms = (p) => Number(times[Math.ceil(p * times.length) - 1].toFixed(2));
    results[name] = { samples: times.length, p50Ms: ms(0.5), p95Ms: ms(0.95), p99Ms: ms(0.99) };
  }
  console.log(JSON.stringify(results));
}

async function main() {
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'Use local ClickHouse');
  const args = process.argv.slice(2);
  assert.ok(
    args.every((arg) => arg === '--smoke'),
    'Only --smoke is supported',
  );
  const smoke = args.includes('--smoke');
  const targets = smoke ? [10000, 100000] : [1000000, 10000000];
  const migrations = resolve(root, 'packages/clickhouse/migrations');
  console.log('ClickHouse', await execute('SELECT version()'), database);
  await execute(`CREATE DATABASE ${database}`);
  try {
    for (const file of readdirSync(migrations)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      const sql = readFileSync(resolve(migrations, file), 'utf8').replaceAll(
        /\btraceai\b/g,
        database,
      );
      for (const statement of sql
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean))
        await execute(statement);
    }
    await execute(`SYSTEM STOP VIEW ${database}.node_cost_metrics_mv`);
    const total = smoke ? 1000 : 100000;
    const sample = await ingest(connection, workspace, total);
    assert.equal(Number(await execute(`SELECT count() FROM ${database}.spans`)), total);
    console.log(JSON.stringify(sample));
    // The service throughput trial and read-size fixture are independent.
    for (const table of ['spans', 'step_metrics_1m', 'run_metrics_1m'])
      await execute(`TRUNCATE TABLE ${database}.${table}`);
    const from = Math.floor(Date.now() / 60000) * 60000 - 86400000;
    let loaded = 0;
    for (const target of targets) {
      while (loaded < target) {
        const count = Math.min(50000, target - loaded);
        await seed(loaded, count, from);
        loaded += count;
        if (loaded % 1000000 === 0) console.log('Loaded', loaded);
        await delay(100);
      }
      await measure(target, from);
    }
  } finally {
    await execute(`DROP DATABASE ${database} SYNC`);
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
