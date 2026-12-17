const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { createRequire } = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const apiRequire = createRequire(path.join(root, 'apps/api/package.json'));
const Fastify = apiRequire('fastify');
const fastifyJwt = apiRequire('@fastify/jwt');
const { createClickHouseMetricsReader, workspaceMetricsRoutes } = apiRequire('./src/metrics.ts');

const endpoint = process.env.CLICKHOUSE_URL || 'http://127.0.0.1:8123';
const user = process.env.CLICKHOUSE_USER || 'traceai';
const password = process.env.CLICKHOUSE_PASSWORD ?? (user === 'traceai' ? 'traceai' : '');
const database = 'traceai_dashboard_bench_' + randomUUID().replaceAll('-', '');
const origin = new URL(endpoint);
origin.searchParams.set('wait_end_of_query', '1');
const workspace = '10000000-0000-4000-8000-000000000001';
const workflow = '20000000-0000-4000-8000-000000000001';
const minutesPerDay = 24 * 60;
const minutes = 30 * minutesPerDay;
const runsPerMinute = Number(process.env.TRACEAI_BENCH_RUNS_PER_MINUTE ?? 4);
const spanCount = minutes * runsPerMinute * 9;
const samples = 20;
const spansPerInsert = 10_000;
const seedPauseMs = 250;
const readinessTimeoutMs = 240_000;
const readinessIntervalMs = 1_000;
const rollupTables = ['run_metrics_1m', 'step_metrics_1m', 'node_cost_metrics'];
const cases = [
  ['runs', 'day'], ['success_rate', 'day'], ['p50', 'day'], ['p95', 'day'], ['p99', 'day'],
  ['input_tokens', 'day'], ['output_tokens', 'day'],
  ['step_errors', 'workflow_node'], ['step_p95', 'workflow_node'], ['cost_usd', 'workflow_node'],
].map(([metric, groupBy]) => ({ metric, groupBy }));

async function execute(sql, timeoutMs = 120_000) {
  const response = await fetch(origin, {
    method: 'POST',
    headers: { 'X-ClickHouse-User': user, 'X-ClickHouse-Key': password },
    body: sql,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const result = await response.text();
  if (!response.ok) throw new Error(result.trim());
  return result.trim();
}

async function waitForReady(label, check) {
  const deadline = performance.now() + readinessTimeoutMs;
  let lastError;
  do {
    try {
      return await check();
    } catch (error) {
      lastError = error;
      await delay(readinessIntervalMs);
    }
  } while (performance.now() < deadline);
  throw new Error(`${label} was not ready within ${readinessTimeoutMs / 1_000} seconds: ${lastError.message}`,
    { cause: lastError });
}

async function seed(from) {
  const migrations = path.join(root, 'packages/clickhouse/migrations');
  for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
    const sql = readFileSync(path.join(migrations, file), 'utf8').replaceAll(/\btraceai\b/g, database);
    for (const statement of sql.split(';').map((part) => part.trim()).filter(Boolean)) {
      await execute(statement);
    }
  }
  await execute(`SYSTEM STOP VIEW ${database}.node_cost_metrics_mv`);
  // Keep background merges out of the burst of synthetic inserts.
  for (const table of ['spans', ...rollupTables]) await execute(`SYSTEM STOP MERGES ${database}.${table}`);
  for (let start = 0; start < spanCount; start += spansPerInsert) {
    const rows = Math.min(spansPerInsert, spanCount - start);
    await execute(`INSERT INTO ${database}.spans
      (workspace_id, workflow_id, trace_id, span_id, parent_span_id, node_id, span_kind, status,
       start_time, duration_ms, gen_ai_system, gen_ai_model, input_tokens, output_tokens, cost_usd, mode)
      WITH number + ${start} AS row_id,
           intDiv(row_id, 9) AS run_id, row_id % 9 AS position,
           intDiv(greatest(toInt64(position) - 1, 0), 2) AS node_number,
           position > 0 AND position % 2 = 0 AS is_llm
      SELECT toUUID(if(run_id % 13 = 0, '10000000-0000-4000-8000-000000000002', '${workspace}')),
        toUUID(concat('20000000-0000-4000-8000-00000000000', toString(run_id % 6 + 1))),
        leftPad(toString(run_id), 32, '0'), leftPad(toString(row_id), 16, '0'),
        if(position = 0, NULL, leftPad(toString(if(is_llm, row_id - 1, run_id * 9)), 16, '0')),
        if(position = 0 OR (is_llm AND run_id % 3 != 0), '', concat('node-', toString(node_number))),
        multiIf(position = 0, 'run', is_llm, 'llm', 'step'),
        if((run_id + position) % 17 = 0, 'error', 'ok'),
        fromUnixTimestamp64Milli(${from}, 'UTC') + toIntervalMinute(intDiv(run_id, ${runsPerMinute})),
        toFloat64(40 + (row_id % 2000)),
        if(is_llm, 'benchmark', ''), if(is_llm, concat('model-', toString(run_id % 5)), ''),
        if(is_llm, 120 + (row_id % 100), NULL), if(is_llm, 45 + (row_id % 200), NULL),
        if(is_llm AND run_id % 19 != 0, toFloat64(row_id % 100) / 10000, NULL),
        if(run_id % 7 = 0, 'test', 'production')
      FROM numbers(${rows})
      SETTINGS max_threads = 1, max_insert_threads = 1, max_block_size = 10000,
        max_insert_block_size = 10000, max_bytes_before_external_group_by = 256000000,
        max_bytes_before_external_sort = 256000000,
        min_insert_block_size_rows = 10000, min_insert_block_size_bytes = 16777216,
        min_insert_block_size_rows_for_materialized_views = 10000,
        min_insert_block_size_bytes_for_materialized_views = 16777216`);
    const loaded = start + rows;
    if (loaded % 250_000 === 0 || loaded === spanCount) console.log(`Loaded ${loaded} of ${spanCount} spans`);
    if (loaded < spanCount) await delay(seedPauseMs);
  }
}

function requestPath({ metric, groupBy }, from, to, workflowId) {
  return `/api/v1/workspaces/${workspace}/metrics?` + new URLSearchParams({
    metric, groupBy, mode: 'production', from: new Date(from).toISOString(), to: new Date(to).toISOString(),
    ...(workflowId && { workflowId }),
  });
}

async function main() {
  assert.ok(Number.isSafeInteger(runsPerMinute) && runsPerMinute > 0 && Number.isSafeInteger(spanCount),
    'TRACEAI_BENCH_RUNS_PER_MINUTE must be a positive whole number.');
  // A private database keeps all fixture writes and cleanup away from app data.
  assert.match(database, /^traceai_dashboard_bench_[a-f0-9]{32}$/);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname), 'Use a local ClickHouse instance.');
  const [version, memoryLimit] = (await waitForReady('ClickHouse', () => execute(
    "SELECT version(), formatReadableSize(getServerSetting('max_server_memory_usage'))", 5_000,
  ))).split('\t');
  // Leave time to seed the fixture before the 30-day TTL can expire its oldest rows.
  const to = (Math.floor(Date.now() / 60_000) + 60) * 60_000;
  const from = to - minutes * 60_000;
  const app = Fastify();
  await execute(`CREATE DATABASE ${database}`);
  try {
    console.log(`Loading the 30-day fixture into ClickHouse ${version} with a ${memoryLimit} server budget`);
    await seed(from);
    assert.equal(Number(await execute(`SELECT count() FROM ${database}.spans`)), spanCount);
    // Let the historical fixture behave like data that has had time to merge.
    console.log('Compacting benchmark spans');
    await execute(`SYSTEM START MERGES ${database}.spans`);
    await execute(`OPTIMIZE TABLE ${database}.spans FINAL`, 600_000);
    console.log('Refreshing pre-aggregated node costs');
    await execute(`SYSTEM START VIEW ${database}.node_cost_metrics_mv`);
    await execute(`SYSTEM REFRESH VIEW ${database}.node_cost_metrics_mv`);
    await execute(`SYSTEM WAIT VIEW ${database}.node_cost_metrics_mv`, 600_000);
    console.log('Compacting benchmark rollups');
    for (const table of rollupTables) {
      await execute(`SYSTEM START MERGES ${database}.${table}`);
      await execute(`OPTIMIZE TABLE ${database}.${table} FINAL`, 600_000);
    }
    console.log(`ClickHouse ${version}, ${spanCount} spans across 30 days, ${samples} Dashboard loads per view`);
    app.register(fastifyJwt, { secret: randomUUID() });
    app.register(workspaceMetricsRoutes, {
      requireWorkspaceRole: async (_user, id) => id === workspace ? { role: 'member' } : null,
      readMetrics: createClickHouseMetricsReader({ endpoint, user, password, database }),
      sendProblem: (reply, status, detail) => reply.code(status).send({ detail }),
    });
    await app.ready();
    const headers = { authorization: 'Bearer ' + app.jwt.sign({ sub: 'benchmark' }) };
    const readinessUrl = requestPath({ metric: 'p95', groupBy: 'day' }, from, to);
    console.log('Waiting for the workspace metrics API');
    await waitForReady('Workspace metrics API', async () => {
      const response = await app.inject({ url: readinessUrl, headers });
      assert.equal(response.statusCode, 200, response.body);
      assert.ok(response.json().points.length > 0, 'Readiness query returned no metrics.');
    });
    const views = [
      { scope: 'All workflows', costGroup: 'day' },
      { scope: 'One workflow', costGroup: 'day', workflowId: workflow },
      { scope: 'All workflows', costGroup: 'workflow' },
      { scope: 'All workflows', costGroup: 'model' },
    ];
    async function measure(item, workflowId) {
      const url = requestPath(item, from, to, workflowId);
      const start = performance.now();
      const response = await app.inject({ url, headers });
      const elapsed = performance.now() - start;
      assert.equal(response.statusCode, 200, `${item.metric}/${item.groupBy}: ${response.body}`);
      assert.ok(response.json().points.length > 0, `${item.metric}/${item.groupBy} returned no data`);
      return elapsed;
    }

    const results = [];
    for (const { scope, workflowId, costGroup } of views) {
      const items = [...cases, { metric: 'cost_usd', groupBy: costGroup }];
      async function load() {
        const requests = await Promise.allSettled(items.map((item) => measure(item, workflowId)));
        return requests.map((result) => {
          if (result.status === 'rejected') throw result.reason;
          return result.value;
        });
      }
      // Each load requests the same eleven queries as the Dashboard in parallel.
      await waitForReady(`${scope} Dashboard warm-up (cost by ${costGroup})`, load);
      const timings = [];
      for (let sample = 0; sample < samples; sample++) timings.push(await load());
      const viewResults = items.map(({ metric, groupBy }, index) => {
        const times = timings.map((timing) => timing[index]).sort((a, b) => a - b);
        return { scope, costGroup, metric, groupBy, p95Ms: times[Math.ceil(samples * 0.95) - 1] };
      });
      console.table(viewResults.map((result) => ({ ...result, p95Ms: result.p95Ms.toFixed(1) })));
      results.push(...viewResults);
    }
    assert.ok(results.every(({ p95Ms }) => p95Ms < 1_000), '30-day p95 must be below 1,000 ms for every query.');
  } finally {
    try {
      await app.close();
    } finally {
      await execute(`DROP DATABASE ${database} SYNC`);
    }
  }
}

main().catch((error) => {
  console.error(error.message, error.cause?.code ?? '');
  process.exitCode = 1;
});
