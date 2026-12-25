const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const checkSql = resolve(__dirname, 'crash-invariants.sql');

async function installStepSuccessLog(tx) {
  await tx`create schema traceai_bench`;
  await tx`
    create table traceai_bench.crashes (
      worker text not null,
      killed_at timestamptz not null default clock_timestamp()
    )
  `;
  await tx`
    create table traceai_bench.claims (
      step_id uuid not null,
      worker text not null,
      claimed_at timestamptz not null default clock_timestamp(),
      released_at timestamptz,
      succeeded boolean default false
    )
  `;
  await tx`
    create unique index active_claim on traceai_bench.claims (step_id) where released_at is null
  `;
  await tx`
    create function traceai_bench.track_claim() returns trigger
    language plpgsql set search_path = pg_catalog as $$
    begin
      if old.status = 'running' then
        update traceai_bench.claims
        set released_at = clock_timestamp(), succeeded = new.status = 'succeeded'
        where step_id = old.id and released_at is null;
      end if;
      if new.status = 'running' then
        insert into traceai_bench.claims (step_id, worker)
        values (new.id, current_setting('application_name'));
      end if;
      return null;
    end;
    $$
  `;
  await tx`
    create trigger traceai_bench_claim after update of status on public.step_runs
    for each row when (old.status is distinct from new.status)
    execute function traceai_bench.track_claim()
  `;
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

async function recoveryReport(database) {
  const [state] =
    await database`select to_regclass('traceai_bench.crashes') is not null as recorded`;
  if (!state.recorded) return null;
  const [report] = await database`
    with interrupted as (
      select c.killed_at, a.step_id
      from traceai_bench.crashes c
      join traceai_bench.claims a on a.worker = c.worker
        and not a.succeeded
        and a.claimed_at <= c.killed_at
        and (a.released_at is null or a.released_at > c.killed_at)
    ), samples as (
      select i.step_id, i.killed_at,
             extract(epoch from min(s.released_at) - i.killed_at) * 1000 as ms
      from interrupted i
      left join traceai_bench.claims s on s.step_id = i.step_id
        and s.succeeded and s.claimed_at > i.killed_at
      group by i.step_id, i.killed_at
    )
    select (select count(*)::int from traceai_bench.crashes) as worker_crashes,
           count(*)::int as interrupted_steps,
           count(ms)::int as recovered_steps,
           count(*) filter (where ms is null)::int as unresolved_steps,
           round(percentile_cont(0.50) within group (order by ms))::int as recovery_p50_ms,
           round(percentile_cont(0.95) within group (order by ms))::int as recovery_p95_ms
    from samples
  `;
  return report;
}

async function verifyCrashInvariants(database, expectedRuns) {
  assert.ok(Number.isSafeInteger(expectedRuns) && expectedRuns > 0, 'Supply a positive run count');
  // A single SQL statement sees the run, step, and history tables at one point in time.
  const [summary] = await database.file(checkSql);
  assert.ok(summary, 'The benchmark database has no runs or step history');
  const recovery = await recoveryReport(database);
  const report = { ...summary, recovery };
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
  if (recovery?.unresolved_steps) violations.push('unresolved_steps');
  if (violations.length) {
    throw new Error(`Crash invariants failed: ${violations.join(', ')}. ${JSON.stringify(report)}`);
  }
  return report;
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
