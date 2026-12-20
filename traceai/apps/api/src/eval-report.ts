import { evalResults, type RunTransaction } from '@traceai/db';
import { sql } from 'drizzle-orm';

type EvalSummary = {
  itemCount: number;
  finishedCount: number;
  gradedCount: number;
  passedCount: number;
  passRate: number | null;
  meanScore: number | null;
  costUsd: string | null;
  costCount: number;
  medianLatencyMs: number | null;
};

export async function readEvalSummary(tx: RunTransaction, evalRunId: string) {
  const [summary] = await tx.execute<EvalSummary>(sql`
    WITH items AS (
      SELECT ${evalResults.status} AS status, ${evalResults.passed} AS passed,
        ${evalResults.costUsd} AS cost_usd, ${evalResults.latencyMs} AS latency_ms, ${evalResults.scores} AS scores
      FROM ${evalResults} WHERE ${evalResults.evalRunId} = ${evalRunId}::uuid
    ), scores AS (
      SELECT CASE WHEN jsonb_typeof(entry->'score') = 'number' THEN (entry->>'score')::numeric END AS score
      FROM items CROSS JOIN LATERAL jsonb_array_elements(items.scores) AS entry
    )
    SELECT count(*)::int AS "itemCount",
      (count(*) FILTER (WHERE status NOT IN ('pending', 'running')))::int AS "finishedCount",
      count(passed)::int AS "gradedCount",
      (count(*) FILTER (WHERE passed))::int AS "passedCount",
      (count(*) FILTER (WHERE passed))::double precision / nullif(count(passed), 0) AS "passRate",
      (SELECT avg(score)::double precision FROM scores WHERE score BETWEEN 0 AND 1) AS "meanScore",
      sum(cost_usd)::text AS "costUsd", count(cost_usd)::int AS "costCount",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS "medianLatencyMs"
    FROM items
  `);
  if (!summary) throw new Error('Evaluation summary query did not return a row.');
  return summary;
}
