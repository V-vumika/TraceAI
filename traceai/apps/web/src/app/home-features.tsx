import { Activity, Braces, Check, GitBranch, Layers, Network, Timer, Webhook, Workflow } from 'lucide-react';
import { Card } from '@/components/ui/card';
import styles from './home.module.css';

const nodes = [
  [Webhook, 'Webhook'], [Braces, 'JavaScript'], [GitBranch, 'Condition'],
  [Network, 'HTTP request'], [Layers, 'LLM'], [Timer, 'Delay'],
] as const;

export function Overview() {
  return (
    <>
      <section className="grid items-start gap-10 md:grid-cols-[2fr_3fr] lg:gap-20">
        <div>
          <h2>Inside a workflow run</h2>
          <p className="mt-6 max-w-xs">Follow a sample support ticket from the incoming webhook to a draft issue.</p>
        </div>
        <div className="grid grid-cols-2 gap-3 lg:gap-5">
          {[
            ['Input', 'Ticket', 'A user reports a crash.'],
            ['Classification', 'Bug', 'JavaScript labels the ticket.'],
            ['Branch taken', 'True', 'The condition selects the bug path.'],
            ['Output', 'Draft', 'The mock model drafts an issue.'],
          ].map(([label, value, copy]) => (
            <Card key={label} className={`${styles.panel} justify-center gap-2 rounded-xl p-4 md:p-6 xl:p-8`}>
              <p className="text-xs md:text-sm">{label}</p>
              <strong className="text-3xl font-medium tracking-tight lg:text-5xl">{value}</strong>
              <p className="text-sm">{copy}</p>
            </Card>
          ))}
        </div>
      </section>
      <section className={styles.band}>
        <h3 className="mb-10 text-center text-sm text-muted-foreground">Nodes you can connect in TraceAI</h3>
        <ul className="grid grid-cols-2 sm:grid-cols-3">
          {nodes.map(([Icon, name]) => (
            <li key={name} className="flex aspect-[2/1] items-center justify-center gap-2 border-border/60 text-sm font-semibold max-sm:nth-[-n+4]:border-b max-sm:odd:border-r sm:text-lg sm:nth-[-n+3]:border-b sm:[&:not(:nth-child(3n))]:border-r">
              <Icon className="size-5" aria-hidden="true" />{name}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

function DashboardPreview() {
  return (
    <div className="h-full min-w-80 overflow-hidden rounded-tl-xl border bg-background text-[10px] shadow-xl">
      <div className="border-b bg-muted/60 p-2 font-mono">●　●　●　　 /dashboard</div>
      <div className="grid grid-cols-[23%_1fr] gap-3 p-3">
        <div className="space-y-3 border-r">
          <b>TraceAI</b>
          {['Workflows', 'Runs', 'Dashboard', 'Database'].map(name => (
            <div key={name} className={name === 'Dashboard' ? 'rounded bg-foreground p-1 text-background' : ''}>{name}</div>
          ))}
        </div>
        <div>
          <b>Ticket triage</b>
          <div className="my-3 grid grid-cols-3 gap-2">
            {['Test run', 'Bug path', 'Succeeded'].map(name => <div key={name} className="rounded border bg-card p-3">{name}</div>)}
          </div>
          <div className="rounded border bg-card p-3">Step duration
            <div className="mt-3 flex h-20 items-end gap-1">
              {[14, 32, 18, 45, 29, 20, 62, 42, 36, 70, 45, 38, 76, 20, 52, 89, 60, 34, 74, 52, 40, 64, 38, 52].map((height, i) => (
                <span key={i} className="flex-1 rounded-t-sm bg-foreground/50" style={{ height: height + '%' }} />
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

const features = [
  [Workflow, 'Visual workflow editor', 'Connect steps on a canvas, then open a node to edit its settings. Start with a blank draft or explore a template.'],
  [GitBranch, 'Conditional routing', 'Send bug reports to an issue draft and other tickets to a reply draft.'],
  [Braces, 'JavaScript steps', 'Transform the input before passing it to the next node.'],
  [Activity, 'Workflow metrics', 'Compare latency, failures and estimated model costs across workflows.'],
  [Layers, 'Run traces', 'Inspect each step to find where the output changed.'],
] as const;

function FeatureCard({ index }: { index: number }) {
  const [Icon, title, copy] = features[index]!;
  const wide = index === 0;
  return (
    <Card className={`${styles.panel} relative gap-0 rounded-xl p-0 ${wide ? 'sm:col-span-2 sm:grid sm:grid-cols-[40%_60%]' : ''}`}>
      <div className="p-6 lg:p-9">
        <Icon aria-hidden="true" className="mb-4 size-5 text-muted-foreground" />
        <h3 className="text-xl font-medium tracking-tight lg:text-2xl">{title}</h3>
        <p className="mt-3 max-w-sm">{copy}</p>
      </div>
      <div aria-hidden="true" className="mt-auto h-52 overflow-hidden pl-6 lg:h-72 lg:pl-9">
        {index === 1 ? (
          <div className="flex h-full flex-col items-start gap-5 pr-5 pt-3 font-mono text-xs">
            <span className="rounded-lg border bg-muted p-3">The app crashes on launch.</span>
            <GitBranch className="ml-[25%] size-6" />
            <span className="self-end rounded-lg border bg-muted p-3">isBug → true</span>
            <span className="self-end rounded bg-foreground px-2 py-1 text-background">Issue draft</span>
          </div>
        ) : index === 2 ? (
          <div className="h-full rounded-tl-xl border bg-background/80 font-mono text-xs">
            <div className="border-b bg-muted p-3">classify.js　　 input.json</div>
            <pre className="p-4 leading-6">{`const ticket = input.ticket;
const isBug = /crash/i.test(ticket);

return {
  ticket,
  isBug,
};`}</pre>
          </div>
        ) : index === 4 ? (
          <div className="mx-auto h-full w-4/5 rounded-t-[2rem] border-6 border-muted bg-background p-4 text-xs shadow-xl">
            <b>TraceAI　/　Run</b>
            {['Receive ticket', 'Classify ticket', 'Is this a bug?', 'Issue draft'].map(name => (
              <div key={name} className="mt-2 flex gap-2 rounded-md bg-card p-2"><Check size={14} />{name}</div>
            ))}
          </div>
        ) : <DashboardPreview />}
      </div>
    </Card>
  );
}

export function SectionGrid() {
  return (
    <section id="workflow-tools" className={styles.band}>
      <h2 className="text-center">Workflow tools in TraceAI</h2>
      <p className="mx-auto mt-6 max-w-2xl text-center text-lg">Build your logic on the canvas, test it with a sample input and inspect the result. Here’s a preview of each step.</p>
      <div className="mt-12 grid gap-4 sm:grid-cols-2">
        {features.map(([, title], index) => <FeatureCard key={title} index={index} />)}
      </div>
    </section>
  );
}
