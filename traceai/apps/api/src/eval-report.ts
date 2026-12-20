import { evalResults, type RunTransaction } from '@traceai/db';
import { eq, inArray, sql } from 'drizzle-orm';

export const evalResultFields = {
  datasetItemId: evalResults.datasetItemId, runId: evalResults.runId, status: evalResults.status,
  scores: evalResults.scores, passed: evalResults.passed, costUsd: evalResults.costUsd, latencyMs: evalResults.latencyMs,
};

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

type ItemGrade = Pick<typeof evalResults.$inferSelect, 'status' | 'passed' | 'scores'>;

function meanItemScore({ scores }: ItemGrade) {
  const values = scores.map(({ score }) => score).filter((score) => Number.isFinite(score) && score >= 0 && score <= 1);
  return values.length ? values.reduce((sum, score) => sum + score, 0) / values.length : null;
}

function compareItem(baseline: ItemGrade | null, candidate: ItemGrade | null, sameSnapshot: boolean, sameScorers: boolean) {
  if (!baseline || !candidate) return { change: 'not_comparable', reason: 'missing_item' } as const;
  if (!sameSnapshot) return { change: 'not_comparable', reason: 'changed_item' } as const;
  if (!sameScorers) return { change: 'not_comparable', reason: 'changed_scorers' } as const;
  if ([baseline, candidate].some(({ status }) => status === 'pending' || status === 'running')) {
    return { change: 'not_comparable', reason: 'unfinished' } as const;
  }
  if (baseline.passed === null || candidate.passed === null) return { change: 'not_comparable', reason: 'ungraded' } as const;
  if (baseline.passed !== candidate.passed) return { change: candidate.passed ? 'improved' : 'regressed' } as const;

  const baselineScore = meanItemScore(baseline);
  const candidateScore = meanItemScore(candidate);
  if (baselineScore !== null && candidateScore !== null) {
    const difference = candidateScore - baselineScore;
    // Treat floating-point rounding noise as equal.
    if (Math.abs(difference) > 1e-12) return { change: difference > 0 ? 'improved' : 'regressed' } as const;
  }
  return { change: 'unchanged' } as const;
}

export async function readEvalComparisonItems(
  tx: RunTransaction, a: string, b: string, sameScorers: boolean, limit: number, offset: number,
) {
  const itemIds = tx.selectDistinct({ id: evalResults.datasetItemId }).from(evalResults)
    .where(inArray(evalResults.evalRunId, [a, b])).orderBy(evalResults.datasetItemId)
    .limit(limit + 1).offset(offset).as('item_ids');
  const sideFields = { ...evalResultFields, input: evalResults.input, expectedOutput: evalResults.expectedOutput };
  const baseline = tx.select(sideFields).from(evalResults).where(eq(evalResults.evalRunId, a)).as('baseline');
  const candidate = tx.select(sideFields).from(evalResults).where(eq(evalResults.evalRunId, b)).as('candidate');
  const preview = (side: typeof baseline | typeof candidate) => ({
    datasetItemId: side.datasetItemId, runId: side.runId, status: side.status, scores: side.scores,
    passed: side.passed, costUsd: side.costUsd, latencyMs: side.latencyMs,
    inputPreview: sql<string>`left(${side.input}::text, 180)`,
  });
  const rows = await tx.select({
    datasetItemId: itemIds.id,
    baseline: preview(baseline),
    candidate: preview(candidate),
    sameSnapshot: sql<boolean>`(${baseline.input} IS NOT DISTINCT FROM ${candidate.input})
      AND (${baseline.expectedOutput} IS NOT DISTINCT FROM ${candidate.expectedOutput})`,
  }).from(itemIds)
    .leftJoin(baseline, eq(baseline.datasetItemId, itemIds.id))
    .leftJoin(candidate, eq(candidate.datasetItemId, itemIds.id))
    .orderBy(itemIds.id);

  const sideResult = (side: typeof rows[number]['baseline']) => side?.datasetItemId && side.status && side.scores
    ? { ...side, datasetItemId: side.datasetItemId, status: side.status, scores: side.scores } : null;
  return {
    results: rows.slice(0, limit).map((row) => {
      const baseline = sideResult(row.baseline);
      const candidate = sideResult(row.candidate);
      return { datasetItemId: row.datasetItemId, baseline, candidate, ...compareItem(baseline, candidate, row.sameSnapshot, sameScorers) };
    }),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}
