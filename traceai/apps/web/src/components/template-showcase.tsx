import { useState } from 'react';
import { workflowTemplates } from '@traceai/nodes';
import { ArrowUpRight, Bot, Braces, Clock3, GitFork, Webhook, Workflow, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';

const icons: Record<string, LucideIcon> = {
  'webhook-trigger': Webhook,
  'schedule-trigger': Clock3,
  javascript: Braces,
  condition: GitFork,
  llm: Bot,
};

type Template = (typeof workflowTemplates)[number];

function Preview({ graph }: { graph: Template['graph'] }) {
  const { nodes, edges } = graph;
  const width = Math.max(...nodes.map((node) => node.position.x)) + 220;
  const positions = new Map(nodes.map(({ id, position }) => [
    id, { x: position.x + 110, y: 146 + position.y },
  ]));

  return (
    <>
      <ol className="mx-auto grid max-w-xs gap-2 px-4 pt-3 sm:hidden">
        {nodes.map(({ id, data }) => {
          const Icon = icons[data.nodeType] ?? Workflow;
          return (
            <li key={id} className="flex items-center gap-3 rounded-xl border border-white/30 bg-[#344766] px-4 py-2 text-sm">
              <Icon className="size-5 text-coral" aria-hidden="true" />{data.label}
            </li>
          );
        })}
      </ol>
      <svg viewBox={`0 0 ${width} 320`} role="img" aria-label={nodes.map((node) => node.data.label).join(', ')}
        className="mx-auto hidden h-72 w-full max-w-[62rem] sm:block">
        {edges.map(({ id, source, target }) => {
          const start = positions.get(source)!;
          const end = positions.get(target)!;
          const mid = (start.x + end.x) / 2;
          return (
            <path key={id} d={`M${start.x + 46} ${start.y} C${mid} ${start.y} ${mid} ${end.y} ${end.x - 46} ${end.y}`}
              fill="none" stroke="#c2d7f5" strokeWidth="2.5" />
          );
        })}
        {nodes.map(({ id, data }) => {
          const { x, y } = positions.get(id)!;
          const Icon = icons[data.nodeType] ?? Workflow;
          const hasInput = edges.some((edge) => edge.target === id);
          const hasOutput = edges.some((edge) => edge.source === id);
          return (
            <g key={id} transform={`translate(${x} ${y})`}>
              <rect x="-48" y="-43" width="96" height="92" rx="22" fill="#15223b" />
              <rect x="-48" y="-46" width="96" height="92" rx="22" fill="#344766" stroke="#8495af" strokeWidth="1.5" />
              <Icon x="-22" y="-22" size={44} strokeWidth={1.8}
                className={hasInput ? hasOutput ? 'text-blue-100' : 'text-white' : 'text-coral'} />
              {hasInput && <circle cx="-48" r="6" fill="white" stroke="#24324d" strokeWidth="2" />}
              {hasOutput && <circle cx="48" r="6" fill="white" stroke="#24324d" strokeWidth="2" />}
              <text y="78" textAnchor="middle" fill="white" fontSize="18" fontWeight="500">{data.label}</text>
            </g>
          );
        })}
      </svg>
    </>
  );
}

export function TemplateShowcase({ pending, onCreate }: {
  pending: boolean;
  onCreate: (slug: string) => void;
}) {
  const [template, setTemplate] = useState(workflowTemplates[0]!);
  const { name, graph, description, slug } = template;
  return (
    <section aria-labelledby="starter-title" className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="starter-title" className="text-xl font-semibold tracking-tight">Start from a template</h2>
        <div role="group" aria-label="Template preview" className="flex w-full gap-1 rounded-3xl border bg-card p-1 sm:w-auto">
          {workflowTemplates.map((item) => (
            <button key={item.slug} type="button" aria-pressed={item.slug === slug}
              className="flex-1 cursor-pointer whitespace-nowrap rounded-full px-2 py-2 text-[11px] font-semibold hover:bg-muted aria-pressed:bg-primary aria-pressed:text-primary-foreground sm:flex-auto sm:px-5 sm:text-xs"
              disabled={pending} onClick={() => setTemplate(item)}>
              {item.name}
            </button>
          ))}
        </div>
      </div>
      <div className="overflow-hidden rounded-3xl bg-showcase text-white dark:border">
        <div className="showcase-grid relative px-2 pt-10 pb-4 sm:px-8 sm:pt-6">
          <div className="absolute top-4 left-5 flex gap-2 font-mono text-[11px] text-blue-100">
            <span className="rounded-full border border-white/20 px-2.5 py-1">{graph.nodes.length} nodes</span>
            <span className="rounded-full border border-white/20 px-2.5 py-1">{graph.edges.length} edges</span>
          </div>
          <Preview graph={graph} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/15 px-6 py-5 sm:px-8">
          <div className="max-w-xl">
            <h3 className="text-xl font-semibold tracking-tight">{name}</h3>
            <p className="mt-1 text-sm text-blue-100">{description}</p>
          </div>
          <Button variant="secondary" disabled={pending} onClick={() => onCreate(slug)}>
            {pending ? 'Creating...' : 'Use ' + name} <ArrowUpRight aria-hidden="true" />
          </Button>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        Each template includes sample input and a mock model. Choose Test run in the editor to try it without an API key.
      </p>
    </section>
  );
}
