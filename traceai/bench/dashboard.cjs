const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { createRequire } = require('node:module');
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
const minutes = 30 * 24 * 60;
const runsPerMinute = Number(process.env.TRACEAI_BENCH_RUNS_PER_MINUTE ?? 4);
const spanCount = minutes * runsPerMinute * 9;
const samples = 20;
const cases = [
  ['runs', 'day'], ['success_rate', 'day'], ['p50', 'day'], ['p95', 'day'], ['p99', 'day'],
  ['input_tokens', 'day'], ['output_tokens', 'day'],
  ['step_errors', 'workflow_node'], ['step_p95', 'workflow_node'], ['cost_usd', 'workflow_node'],
].map(([metric, groupBy]) => ({ metric, groupBy }));

async function execute(sql) {
  const response = await fetch(origin, {
    method: 'POST',
    headers: { 'X-ClickHouse-User': user, 'X-ClickHouse-Key': password },
    body: sql,
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
  });
  const result = await response.text();
  if (!response.ok) throw new Error(result.trim());
  return result.trim();
}

async function seed(from) {
  const migrations = path.join(root, 'packages/clickhouse/migrations');
  for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
    const sql = readFileSync(path.join(migrations, file), 'utf8').replaceAll(/\btraceai\b/g, database);
    for (const statement of sql.split(';').map((part) => part.trim()).filter(Boolean)) {
      await execute(statement);
    }
  }
  // Small insert blocks keep the materialized views within local Docker memory.
  for (let day = 0; day < 30; day += 5) {
    await execute(`INSERT INTO ${database}.spans
      (workspace_id, workflow_id, trace_id, span_id, parent_span_id, node_id, span_kind, status,
       start_time, duration_ms, gen_ai_system, gen_ai_model, input_tokens, output_tokens, cost_usd, mode)
      WITH number + ${day * 1440 * runsPerMinute * 9} AS row_id,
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
      FROM numbers(${5 * 1440 * runsPerMinute * 9})
      SETTINGS max_threads = 1, max_insert_threads = 1, max_block_size = 4096,
        min_insert_block_size_rows = 4096, min_insert_block_size_bytes = 0,
        min_insert_block_size_rows_for_materialized_views = 4096,
        min_insert_block_size_bytes_for_materialized_views = 0`);
    console.log(`Loaded days ${day + 1}–${day + 5}`);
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
  const version = await execute('SELECT version()');
  // Leave time to seed the fixture before the 30-day TTL can expire its oldest rows.
  const to = (Math.floor(Date.now() / 60_000) + 60) * 60_000;
  const from = to - minutes * 60_000;
  const app = Fastify();
  await execute(`CREATE DATABASE ${database}`);
  try {
    console.log(`Loading the 30-day fixture into ClickHouse ${version}`);
    await seed(from);
    assert.equal(Number(await execute(`SELECT count() FROM ${database}.spans`)), spanCount);
    console.log(`ClickHouse ${version}, ${spanCount} spans across 30 days, ${samples} Dashboard loads per view`);
    app.register(fastifyJwt, { secret: randomUUID() });
    app.register(workspaceMetricsRoutes, {
      requireWorkspaceRole: async (_user, id) => id === workspace ? { role: 'member' } : null,
      readMetrics: createClickHouseMetricsReader({ endpoint, user, password, database }),
      sendProblem: (reply, status, detail) => reply.code(status).send({ detail }),
    });
    await app.ready();
    const headers = { authorization: 'Bearer ' + app.jwt.sign({ sub: 'benchmark' }) };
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
      await load();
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
