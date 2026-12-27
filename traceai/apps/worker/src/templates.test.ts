import {
  compileGraphForPublish,
  configTemplate,
  nextPendingStatus,
  resolveTemplate,
} from '@traceai/engine';
import { nextCronFire, workflowTemplates } from '@traceai/nodes';
import { expect, it } from 'vitest';
import { executeNode } from './executors';

// Exercise the saved graphs through the real compiler, sandbox and mock LLM.
async function run(slug: string, input?: Record<string, unknown>) {
  const template = workflowTemplates.find((item) => item.slug === slug)!;
  const graph = JSON.parse(JSON.stringify(template.graph)) as typeof template.graph;
  const compiled = compileGraphForPublish(graph);
  const trigger = input ?? template.sampleInput;
  const steps = new Map<string, { status: string; branch: string | null }>();
  let output: unknown = trigger;
  for (const id of compiled.topologicalOrder) {
    const { data } = graph.nodes.find((node) => node.id === id)!;
    if (data.nodeType.endsWith('-trigger')) {
      steps.set(id, { status: 'succeeded', branch: null });
      continue;
    }
    if (nextPendingStatus(compiled, id, steps) === 'skipped') {
      steps.set(id, { status: 'skipped', branch: null });
      continue;
    }
    const config = Object.fromEntries(
      Object.entries(data.config).map(([field, value]) => {
        const expr = configTemplate(data.nodeType, field, value);
        return [
          field,
          expr === undefined ? value : resolveTemplate(expr, { input: output, trigger }),
        ];
      }),
    );
    const result = await executeNode({
      nodeType: data.nodeType,
      config,
      nodeId: id,
      input: output,
      trigger,
      runId: 'run',
      workflowId: slug,
      workspaceId: 'workspace',
      attempt: 1,
      iteration: 0,
      idempotencyKey: 'run:' + id + ':0',
      safeMode: false,
      log: () => undefined,
      settings: { timeoutSeconds: 30, maxRetries: 0, continueOnError: false },
    });
    if (result.status !== 'success') throw new Error(JSON.stringify(result));
    steps.set(id, { status: 'succeeded', branch: result.branch ?? null });
    output = result.output;
  }
  return output;
}

it('provides three independent, publishable, credential-free templates', () => {
  expect(workflowTemplates.map((item) => item.slug)).toEqual([
    'ticket-triage',
    'qa-bot',
    'daily-report',
  ]);
  for (const { graph } of workflowTemplates) {
    expect(compileGraphForPublish(graph).topologicalOrder).toHaveLength(graph.nodes.length);
    expect(graph.nodes.filter((n) => n.data.nodeType.endsWith('-trigger'))).toHaveLength(1);
    for (const { data } of graph.nodes) {
      expect(['webhook-trigger', 'schedule-trigger', 'llm', 'condition', 'javascript']).toContain(
        data.nodeType,
      );
      if (data.nodeType === 'llm') expect(data.config.provider).toBe('mock');
    }
  }
});

it('routes the sample bug to engineering and billing to support', async () => {
  expect(await run('ticket-triage')).toContain('Engineering issue for review: The checkout page');
  expect(await run('ticket-triage', { ticket: 'Please refund this invoice' })).toContain(
    '[billing]: Please refund',
  );
}, 30000);

it('cites a guide entry and declines unknown questions', async () => {
  expect(await run('qa-bot')).toContain(
    'safe mode to replay a run with mocked side effects. [Guide §2]',
  );
  expect(await run('qa-bot', { question: 'How far is the moon?' })).toContain(
    'No matching guide entry',
  );
}, 30000);

it('runs daily at 09:00 UTC and reports the change from sample or supplied counts', async () => {
  const config = workflowTemplates[2]!.graph.nodes[0]!.data.config;
  expect(
    nextCronFire(
      String(config.cron),
      String(config.timezone),
      new Date('2026-01-01T09:00:00Z'),
    ).toISOString(),
  ).toBe('2026-01-02T09:00:00.000Z');
  const sample = await run('daily-report');
  expect(sample).toContain('17 opened, 16 closed. Backlog change: 1.');
  expect(await run('daily-report', {})).toEqual(sample);
  expect(await run('daily-report', { teams: [{ opened: 1, closed: 3 }] })).toContain(
    'Backlog change: -2.',
  );
}, 40000);

it('rejects missing tickets and negative report counts before drafting', async () => {
  await expect(run('ticket-triage', {})).rejects.toThrow(/sandbox-error/);
  await expect(run('daily-report', { teams: [{ opened: -1, closed: 0 }] })).rejects.toThrow(
    /sandbox-error/,
  );
}, 30000);
