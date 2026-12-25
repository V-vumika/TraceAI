-- Read one consistent snapshot of the dedicated crash database. In the four-node
-- benchmark every path is selected and every node runs once at iteration zero.
with runs as (
  select r.id, r.status, r.finished_at, r.input, v.definition
  from public.workflow_runs r
  left join public.workflow_versions v
    on v.id = r.workflow_version_id and v.workflow_id = r.workflow_id
), expected as (
  select r.id as run_id, node->>'id' as node_id, 0 as iteration,
         case when node->'data'->>'nodeType' = 'llm' then
           replace(node->'data'->'config'->>'prompt', '{{ input.ticket }}', r.input->>'ticket')
         end as prompt
  from runs r
  cross join lateral jsonb_array_elements(r.definition->'nodes') as node
), history as (
  select run_id, node_id, iteration, count(*) as writes
  from traceai_bench.step_successes
  group by run_id, node_id, iteration
), checked as (
  select run_id, node_id, iteration, e.run_id is not null as expected,
         s.id is not null as present, s.status, s.finished_at, s.attempt,
         coalesce(h.writes, 0) as writes, e.prompt, m.calls
  from expected e
  full join public.step_runs s using (run_id, node_id, iteration)
  full join history h using (run_id, node_id, iteration)
  full join traceai_bench.mock_calls m on m.prompt = e.prompt
), run_totals as (
  select count(*)::int as runs,
         count(*) filter (where status in ('succeeded','failed','cancelled','timed_out')
                         and finished_at is not null)::int as terminal_runs,
         count(*) filter (where status <> 'succeeded')::int as unsuccessful_runs,
         count(*) filter (where jsonb_array_length(definition->'nodes') is distinct from 4)::int as invalid_versions
  from runs
)
select run_totals.*,
       count(*) filter (where expected)::int as expected_steps,
       count(*) filter (where expected and not present)::int as missing_steps,
       count(*) filter (where present and not expected)::int as unexpected_steps,
       count(*) filter (where present and (status <> 'succeeded' or finished_at is null))::int as incomplete_steps,
       count(*) filter (where present and attempt <> 1)::int as unexpected_attempts,
       coalesce(sum(writes), 0)::int as step_success_writes,
       count(*) filter (where writes > 1)::int as duplicate_successes,
       count(*) filter (where writes > 0 and (not present or status <> 'succeeded'))::int as lost_successes,
       count(*) filter (where status = 'succeeded' and writes = 0)::int as unlogged_successes,
       count(distinct prompt)::int as mock_keys,
       coalesce(sum(calls), 0)::int as mock_calls,
       count(*) filter (where prompt is not null and calls is null)::int as missing_calls,
       count(*) filter (where calls is not null and (prompt is null or attempt is null))::int as unexpected_calls,
       count(*) filter (where calls > attempt)::int as excess_calls
from run_totals cross join checked
group by run_totals.runs, run_totals.terminal_runs, run_totals.unsuccessful_runs, run_totals.invalid_versions;
