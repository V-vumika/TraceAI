const assert = require('node:assert/strict');

async function installStepSuccessLog(database) {
  await database.begin(async (tx) => {
    await tx`create schema traceai_bench`;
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
  });
}

async function verifyCrashInvariants(database, { expectedRuns, expectedSteps }) {
  return database.begin(async (tx) => {
    // Wait for in-flight writes and hold both run and step state steady during verification.
    await tx`lock table public.workflow_runs, public.step_runs in share mode`;
    const [runs] = await tx`
      select count(*)::int as total,
             count(*) filter (
               where status not in ('succeeded', 'failed', 'cancelled', 'timed_out')
                  or finished_at is null
             )::int as unfinished
      from public.workflow_runs
    `;
    assert.equal(runs.total, expectedRuns, 'Unexpected number of benchmark runs');
    assert.equal(runs.unfinished, 0, 'Some benchmark runs never reached a terminal state');

    // Group the append-only history by the same identity used to persist steps.
    const duplicates = await tx`
      select run_id, node_id, iteration, count(*)::int as successes
      from traceai_bench.step_successes
      group by run_id, node_id, iteration
      having count(*) > 1
      limit 10
    `;
    assert.deepEqual([...duplicates], [], 'Some steps were recorded as succeeded more than once');

    const [steps] = await tx`
      select
        (select count(*)::int from traceai_bench.step_successes) as success_writes,
        (select count(*)::int from public.step_runs where status = 'succeeded') as succeeded,
        (select count(*)::int
           from public.step_runs
           join traceai_bench.step_successes using (run_id, node_id, iteration)
          where status = 'succeeded') as matched
    `;
    assert.equal(steps.succeeded, expectedSteps, 'Unexpected number of successful steps');
    assert.equal(
      steps.success_writes,
      expectedSteps,
      'Success history has missing or extra writes',
    );
    assert.equal(
      steps.matched,
      expectedSteps,
      'Success history does not match the successful steps',
    );

    return {
      terminalRuns: runs.total,
      stepSuccessWrites: steps.success_writes,
      duplicateSuccesses: 0,
    };
  });
}

module.exports = { installStepSuccessLog, verifyCrashInvariants };
