import { datasetItems, evalResults, evalRuns, type RunTransaction } from '@traceai/db';
import { eq, sql } from 'drizzle-orm';

export async function createEvaluation(tx: RunTransaction, values: typeof evalRuns.$inferInsert, sourceEvalRunId?: string) {
  const [evalRun] = await tx.insert(evalRuns).values(values).returning();
  if (!evalRun) throw new Error('Failed to create evaluation.');

  const source = sourceEvalRunId ? sql`
    SELECT ${evalResults.datasetId}, ${evalResults.datasetItemId}, ${evalResults.input}, ${evalResults.expectedOutput}
    FROM ${evalResults} WHERE ${evalResults.evalRunId} = ${sourceEvalRunId}::uuid
  ` : sql`
    SELECT ${datasetItems.datasetId}, ${datasetItems.id}, ${datasetItems.input}, ${datasetItems.expectedOutput}
    FROM ${datasetItems} WHERE ${datasetItems.datasetId} = ${values.datasetId}::uuid FOR KEY SHARE
  `;
  const [snapshot] = await tx.execute<{ count: number }>(sql`
    WITH source AS (${source}), items AS (
      INSERT INTO ${evalResults} (eval_run_id, dataset_id, dataset_item_id, input, expected_output)
      SELECT ${evalRun.id}::uuid, source.* FROM source RETURNING 1
    ) SELECT count(*)::int AS count FROM items
  `);
  const itemCount = snapshot?.count ?? 0;
  if (itemCount) return { evalRun, itemCount };
  await tx.delete(evalRuns).where(eq(evalRuns.id, evalRun.id));
  return null;
}
