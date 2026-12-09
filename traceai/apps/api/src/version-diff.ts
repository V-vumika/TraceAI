import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

// Matching needs only the saved IDs, including in older graph formats.
const entrySchema = z.looseObject({ id: z.string().min(1) });
const graphSchema = z.object({ nodes: z.array(entrySchema), edges: z.array(entrySchema) });
type Entry = z.infer<typeof entrySchema>;

function diffEntries(before: Entry[], after: Entry[]) {
  const previousById = new Map(before.map((entry) => [entry.id, entry]));
  const currentById = new Map(after.map((entry) => [entry.id, entry]));
  if (previousById.size !== before.length || currentById.size !== after.length) return;

  const added: Entry[] = [];
  const changed: { id: string; before: Entry; after: Entry }[] = [];
  for (const entry of after) {
    const previous = previousById.get(entry.id);
    if (!previous) added.push(entry);
    else if (!isDeepStrictEqual(previous, entry)) {
      changed.push({ id: entry.id, before: previous, after: entry });
    }
  }
  const removed = before.filter(({ id }) => !currentById.has(id));
  return { added, removed, changed };
}

export function compareVersionGraphs(before: unknown, after: unknown) {
  const previous = graphSchema.safeParse(before);
  const current = graphSchema.safeParse(after);
  if (!previous.success || !current.success) return;

  const nodes = diffEntries(previous.data.nodes, current.data.nodes);
  const edges = diffEntries(previous.data.edges, current.data.edges);
  if (!nodes || !edges) return;
  return { nodes, edges };
}
