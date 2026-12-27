import type { Graph } from './graph-validator';

function node(
  id: string,
  nodeType: string,
  label: string,
  x: number,
  config: Record<string, unknown> = {},
  y = 0,
) {
  return { id, type: 'workflow', position: { x, y }, data: { nodeType, label, config } };
}

function edge(source: string, target: string, sourceHandle?: 'true' | 'false') {
  return { id: source + '-' + target, source, target, ...(sourceHandle && { sourceHandle }) };
}

// Keep the editable JavaScript independent of application imports. It runs in the node sandbox.
const classify = `const ticket = String(input?.ticket ?? '').trim();
if (!ticket) throw new Error('Provide a ticket.');
const text = ticket.toLowerCase();
let category = 'other';
if (/invoice|billing|refund|charge/.test(text)) category = 'billing';
else if (/bug|crash|broken|error/.test(text)) category = 'bug';
else if (/feature|request|suggestion/.test(text)) category = 'feature';
return { ticket, category, isBug: category === 'bug' };`;

const retrieve = `const question = String(input?.question ?? '').trim().toLowerCase();
const guide = [
  { terms: ['publish', 'publishing'], source: 'Guide §1', answer: 'Publish the draft to create a fixed workflow version.' },
  { terms: ['replay', 'safe mode'], source: 'Guide §2', answer: 'Use safe mode to replay a run with mocked side effects.' },
  { terms: ['webhook'], source: 'Guide §3', answer: 'Publish a Webhook Trigger and POST JSON to its private URL.' }
];
const match = guide.find(page => page.terms.some(term => question.includes(term)));
if (!match) return { answer: 'No matching guide entry. Ask a teammate.', source: 'No citation' };
return { answer: match.answer, source: match.source };`;

const sampleTeams = [
  { team: 'Support', opened: 12, closed: 10 },
  { team: 'Billing', opened: 5, closed: 6 },
];

const summarize = `const rows = input?.teams ?? ${JSON.stringify(sampleTeams, null, 2)};
if (!Array.isArray(rows)) throw new Error('Expected a teams array.');
let opened = 0;
let closed = 0;
for (const row of rows) {
  if (![row?.opened, row?.closed].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Expected non-negative integer counts.');
  }
  opened += row.opened;
  closed += row.closed;
}
return { opened, closed, change: opened - closed };`;

export const workflowTemplates = [
  {
    slug: 'ticket-triage',
    name: 'Ticket triage',
    description: 'Classify a support ticket and prepare an issue or a reply for review.',
    sampleInput: { ticket: 'The checkout page crashes when I apply a coupon.' },
    graph: {
      nodes: [
        node('ticket', 'webhook-trigger', 'Receive ticket', 0),
        node('classify', 'javascript', 'Classify ticket', 288, { code: classify }),
        node('route', 'condition', 'Is this a bug?', 576, { expression: '{{ input.isBug }}' }),
        node(
          'issue',
          'llm',
          'Bug · Issue draft',
          864,
          {
            provider: 'mock',
            prompt: 'Engineering issue for review: {{ input.ticket }}',
          },
          -90,
        ),
        node(
          'reply',
          'llm',
          'Other · Reply draft',
          864,
          {
            provider: 'mock',
            prompt: 'Support reply for review [{{ input.category }}]: {{ input.ticket }}',
          },
          90,
        ),
      ],
      edges: [
        edge('ticket', 'classify'),
        edge('classify', 'route'),
        edge('route', 'issue', 'true'),
        edge('route', 'reply', 'false'),
      ],
    },
  },
  {
    slug: 'qa-bot',
    name: 'Q&A bot',
    description: 'Find a local guide entry and preview the answer with its source.',
    sampleInput: { question: 'How do I replay a run in safe mode?' },
    graph: {
      nodes: [
        node('question', 'webhook-trigger', 'Receive question', 0),
        node('lookup', 'javascript', 'Search the guide', 288, { code: retrieve }),
        node('answer', 'llm', 'Answer with source', 576, {
          provider: 'mock',
          prompt: '{{ input.answer }} [{{ input.source }}]',
        }),
      ],
      edges: [edge('question', 'lookup'), edge('lookup', 'answer')],
    },
  },
  {
    slug: 'daily-report',
    name: 'Daily report',
    description: 'Summarize ticket volume and backlog change every day at 09:00 UTC.',
    sampleInput: { teams: sampleTeams },
    graph: {
      nodes: [
        node('morning', 'schedule-trigger', 'Daily at 09:00 UTC', 0, {
          cron: '0 9 * * *',
          timezone: 'UTC',
        }),
        node('totals', 'javascript', 'Total tickets', 288, { code: summarize }),
        node('report', 'llm', 'Daily summary', 576, {
          provider: 'mock',
          prompt:
            'Daily report: {{ input.opened }} opened, {{ input.closed }} closed. Backlog change: {{ input.change }}.',
        }),
      ],
      edges: [edge('morning', 'totals'), edge('totals', 'report')],
    },
  },
] satisfies Array<{
  slug: string;
  name: string;
  description: string;
  sampleInput: Record<string, unknown>;
  graph: Graph;
}>;
