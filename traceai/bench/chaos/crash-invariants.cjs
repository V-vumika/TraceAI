const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const checkSql = resolve(__dirname, 'crash-invariants.sql');

async function installStepSuccessLog(tx) {
  await tx`create schema traceai_bench`;
  await tx`
      create table traceai_bench.mock_calls (
        prompt text primary key,
        calls bigint not null check (calls > 0)
      )
    `;
  await tx`
      create table traceai_bench.step_successes (
        run_id uuid not null,
        node_id text not null,
        iteration integer not null
      )
    `;
  await tx`
      create function traceai_bench.record_step_success()
      returns trigger
      language plpgsql
      set search_path = pg_catalog
      as $$
      begin
        insert into traceai_bench.step_successes (run_id, node_id, iteration)
        values (new.run_id, new.node_id, new.iteration);
        return null;
      end;
      $$
    `;
  await tx`
      create trigger traceai_bench_step_success
      after insert or update of status on public.step_runs
      for each row when (new.status = 'succeeded')
      execute function traceai_bench.record_step_success()
    `;
}

async function saveMockCalls(database, redis) {
  const counts = await redis.hgetall('traceai_bench:mock_calls');
  await database`
    insert into traceai_bench.mock_calls (prompt, calls)
    select key, value::bigint from jsonb_each_text(${JSON.stringify(counts)}::text::jsonb)
  `;
}

async function verifyCrashInvariants(database, expectedRuns) {
  assert.ok(Number.isSafeInteger(expectedRuns) && expectedRuns > 0, 'Supply a positive run count');
  // A single SQL statement sees the run, step, and history tables at one point in time.
  const [summary] = await database.file(checkSql);
  assert.ok(summary, 'The benchmark database has no runs or step history');
  const expected = {
    runs: expectedRuns,
    terminal_runs: expectedRuns,
    unsuccessful_runs: 0,
    invalid_versions: 0,
    expected_steps: expectedRuns * 4,
    missing_steps: 0,
    unexpected_steps: 0,
    incomplete_steps: 0,
    unexpected_attempts: 0,
    step_success_writes: expectedRuns * 4,
    duplicate_successes: 0,
    lost_successes: 0,
    unlogged_successes: 0,
    mock_keys: expectedRuns * 2,
    mock_calls: expectedRuns * 2,
    missing_calls: 0,
    unexpected_calls: 0,
    excess_calls: 0,
  };
  const violations = Object.keys(expected).filter((key) => summary[key] !== expected[key]);
  if (violations.length) {
    throw new Error(
      `Crash invariants failed: ${violations.join(', ')}. ${JSON.stringify(summary)}`,
    );
  }
  return summary;
}

module.exports = { installStepSuccessLog, saveMockCalls, verifyCrashInvariants };

if (require.main === module) {
  const { createRequire } = require('node:module');
  const postgres = createRequire(resolve(__dirname, '../../packages/db/package.json'))('postgres');
  assert.ok(process.env.DATABASE_URL, 'Set DATABASE_URL to the completed crash benchmark database');
  const database = postgres(process.env.DATABASE_URL, { max: 1 });
  verifyCrashInvariants(database, Number(process.env.TRACEAI_CHAOS_RUNS ?? 1_000))
    .then((summary) => console.log('Crash invariants passed', JSON.stringify(summary)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    })
    .finally(() => database.end());
}
