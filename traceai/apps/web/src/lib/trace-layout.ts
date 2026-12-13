import type { RunTraceSpan } from './runs-api';

// The trace API returns UTC timestamps with six fractional digits. Date.parse drops the last three.
function traceMicros(timestamp: string) {
  return Date.parse(timestamp.slice(0, 19) + 'Z') * 1_000 + Number(timestamp.slice(20, 26));
}

export function traceTimeline(spans: RunTraceSpan[]) {
  let earliest = Infinity;
  let latest = -Infinity;
  const timed = spans.map((span) => {
    const start = traceMicros(span.startTime);
    const end = traceMicros(span.endTime);
    earliest = Math.min(earliest, start);
    latest = Math.max(latest, end);
    return { span, start, end };
  });
  const duration = Math.max(0, latest - earliest);
  const scale = duration || 1;
  return {
    durationMs: duration / 1_000,
    rows: timed.map(({ span, start, end }) => ({
      span,
      offsetMs: (start - earliest) / 1_000,
      offsetPercent: ((start - earliest) / scale) * 100,
      widthPercent: ((end - start) / scale) * 100,
    })),
  };
}

type TreeRow = { span: RunTraceSpan; depth: number };

export function traceTree(spans: RunTraceSpan[]) {
  const ids = new Set(spans.map(({ spanId }) => spanId));
  const roots: RunTraceSpan[] = [];
  const children = new Map<string, RunTraceSpan[]>();
  for (const span of spans) {
    const parent = span.parentSpanId;
    if (parent && parent !== span.spanId && ids.has(parent)) {
      const siblings = children.get(parent);
      if (siblings) siblings.push(span);
      else children.set(parent, [span]);
    } else {
      roots.push(span);
    }
  }

  const rows: TreeRow[] = [];
  const visited = new Set<string>();
  // Visit any unplaced span as a root so an invalid parent cycle cannot hide it.
  for (const root of [...roots, ...spans]) {
    if (visited.has(root.spanId)) continue;
    const pending: TreeRow[] = [{ span: root, depth: 0 }];
    while (pending.length) {
      const row = pending.pop()!;
      if (visited.has(row.span.spanId)) continue;
      visited.add(row.span.spanId);
      rows.push(row);
      const branch = children.get(row.span.spanId) ?? [];
      for (let index = branch.length - 1; index >= 0; index--) {
        pending.push({ span: branch[index]!, depth: row.depth + 1 });
      }
    }
  }
  return rows.map((row, index) => ({
    ...row,
    hasChildren: (rows[index + 1]?.depth ?? 0) > row.depth,
  }));
}
