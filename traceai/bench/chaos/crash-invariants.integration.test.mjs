import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import {
  installStepSuccessLog,
  saveMockCalls,
  verifyCrashInvariants,
} from './crash-invariants.cjs';

const postgres = createRequire(new URL('../../packages/db/package.json', import.meta.url))(
  'postgres',
);
const databaseUrl = process.env.TRACEAI_CHAOS_TEST_DATABASE_URL;

// Use a separate, empty database. The trigger, fixtures, and each fault roll back.
it.skipIf(!databaseUrl)(
  'checks a healthy batch and identifies each corrupted invariant',
  async () => {
    const database = postgres(databaseUrl, { max: 1 });
    const rollback = new Error('Roll back the benchmark fixture');
    try {
      await database.begin(async (tx) => {
        const [state] = await tx`select exists(select 1 from workflows) as occupied`;
        expect(state.occupied).toBe(false);
        await installStepSuccessLog(tx);
        const [ws] = await tx`insert into workspaces (name) values ('Invariant test') returning id`;
        const [workflow] = await tx`
        insert into workflows (workspace_id, name, definition)
        values (${ws.id}, 'Mock workflow', '{}') returning id
      `;
        const nodes = [
          { id: 'start', data: { nodeType: 'manual-trigger' } },
          ...['classify', 'summarize'].map((id) => ({
            id,
            data: {
              nodeType: 'llm',
              config: { provider: 'mock', prompt: id + ' {{ input.ticket }}' },
            },
          })),
          { id: 'merge', data: { nodeType: 'merge' } },
        ];
        const [version] = await tx`
        insert into workflow_versions (workflow_id, version, definition)
        values (${workflow.id}, 1, ${tx.json({ nodes })}) returning id
      `;
        const [run] = await tx`
        insert into workflow_runs (workflow_id, workflow_version_id, input, status, finished_at)
        values (${workflow.id}, ${version.id}, '{"ticket":"ticket-1"}', 'succeeded', now()) returning id
      `;
        await tx`
        insert into step_runs (run_id, node_id, status, finished_at)
        select ${run.id}, node->>'id', 'succeeded', now()
        from workflow_versions, jsonb_array_elements(definition->'nodes') node
      `;
        await saveMockCalls(tx, {
          hgetall: async () => ({ 'classify ticket-1': '1', 'summarize ticket-1': '1' }),
        });
        expect(await verifyCrashInvariants(tx, 1)).toMatchObject({
          terminal_runs: 1,
          step_success_writes: 4,
          mock_calls: 2,
          recovery: {
            worker_crashes: 0,
            recovered_steps: 0,
            recovery_p50_ms: null,
            recovery_p95_ms: null,
          },
        });
        await expect(
          tx.savepoint(async (fixture) => {
            await fixture`set local application_name = 'chaos-worker-0'`;
            await fixture`update step_runs set status = 'running' where node_id in ('classify','summarize')`;
            await fixture`insert into traceai_bench.crashes (worker) values ('chaos-worker-0'), ('idle')`;
            await expect(verifyCrashInvariants(fixture, 1)).rejects.toThrow('unresolved_steps');
            await fixture`update step_runs set status = 'queued' where status = 'running'`;
            await fixture`set local application_name = 'replacement'`;
            await fixture`update step_runs set status = 'running' where status = 'queued'`;
            await fixture`update step_runs set status = 'succeeded' where status = 'running'`;
            // Put the two recovery writes exactly 1s and 3s after the crash.
            await fixture`
            update traceai_bench.claims a set released_at = c.killed_at +
              case when s.node_id = 'classify' then interval '1 second' else interval '3 seconds' end
            from step_runs s, traceai_bench.crashes c
            where a.step_id = s.id and a.succeeded and c.worker = 'chaos-worker-0'
          `;
            // Both repeated success writes must fail verification while preserving the timings.
            await expect(verifyCrashInvariants(fixture, 1)).rejects.toThrow(
              /duplicate_successes.*"recovery_p50_ms":2000,"recovery_p95_ms":2900/,
            );
            throw rollback;
          }),
        ).rejects.toBe(rollback);
        await expect(verifyCrashInvariants(tx, 2)).rejects.toThrow(/failed: runs/);

        const cases = [
          ['terminal_runs', "update workflow_runs set status = 'running'"],
          ['terminal_runs', 'update workflow_runs set finished_at = null'],
          ['unsuccessful_runs', "update workflow_runs set status = 'failed'"],
          ['invalid_versions', 'update workflow_runs set workflow_version_id = null'],
          ['missing_steps', "delete from step_runs where node_id = 'start'"],
          ['unexpected_steps', "update step_runs set iteration = 1 where node_id = 'merge'"],
          ['incomplete_steps', "update step_runs set finished_at = null where node_id = 'merge'"],
          ['unexpected_attempts', "update step_runs set attempt = 2 where node_id = 'classify'"],
          [
            'duplicate_successes',
            "update step_runs set status = 'succeeded' where node_id = 'classify'",
          ],
          ['lost_successes', "update step_runs set status = 'queued' where node_id = 'merge'"],
          [
            'unlogged_successes',
            "delete from traceai_bench.step_successes where node_id = 'merge'",
          ],
          [
            'missing_calls',
            "delete from traceai_bench.mock_calls where prompt = 'classify ticket-1'",
          ],
          ['unexpected_calls', "insert into traceai_bench.mock_calls values ('unknown', 1)"],
          [
            'excess_calls',
            "update traceai_bench.mock_calls set calls = 2 where prompt = 'summarize ticket-1'",
          ],
          // Equal totals can hide a missing node or a duplicate success under another key.
          ['missing_steps', "update step_runs set node_id = 'unknown' where node_id = 'start'"],
          [
            'duplicate_successes',
            "update traceai_bench.step_successes set node_id = 'merge' where node_id = 'classify'",
          ],
          [
            'missing_calls',
            "update traceai_bench.mock_calls set prompt = 'wrong' where prompt = 'classify ticket-1'",
          ],
        ];
        for (const [counter, mutation] of cases) {
          await expect(
            tx.savepoint(async (fixture) => {
              await fixture.unsafe(mutation);
              await verifyCrashInvariants(fixture, 1);
            }),
            mutation,
          ).rejects.toThrow(counter);
        }
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      await database.end();
    }
  },
  60_000,
);
