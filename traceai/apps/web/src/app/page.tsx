import Link from 'next/link';
import { Activity, ArrowRight, Braces, ChartColumn, GitBranch, Layers, ListChecks, MessageCircle, Play, Table2, Timer, Workflow } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { HomeFeatures } from '@/components/ui/ink-orbit-features';
import { Hero } from '@/components/ui/hero-1';
import { Navbar } from './home-nav';
import { Overview, SectionGrid } from './home-features';
import styles from './home.module.css';

const blueprintSteps = [
  { title: 'Plain-English question', detail: 'Ask about customers, open invoices, or monthly trends.', tag: 'trigger', icon: MessageCircle, color: 'var(--chart-1)' },
  { title: 'Connect to sheet', detail: 'Read the data from a spreadsheet.', tag: 'idempotent', icon: Table2, color: 'var(--chart-2)' },
  { title: 'Translate to query', detail: 'Build a calculation and check the result.', tag: '120ms', icon: Braces, color: 'var(--chart-4)' },
  { title: 'Answer and chart', detail: 'Share the result with your team as a chart.', tag: '200 OK', icon: ChartColumn, color: 'var(--chart-3)' },
];

function WorkflowBlueprint() {
  return (
    <figure className={styles.blueprint}>
      <figcaption className="flex flex-wrap items-center gap-3 border-b bg-card px-5 py-4">
        <Workflow aria-hidden="true" className="size-5" />
        <span className="font-semibold tracking-tight">Workflow Blueprint</span>
        <span className="ml-auto text-xs text-muted-foreground">Sample run</span>
      </figcaption>
      <ol className={styles.steps}>
        {blueprintSteps.map(({ title, detail, tag, icon: Icon, color }, index) => (
          <li key={title} className={styles.step} style={{ borderColor: color }}>
            <div className="flex items-center justify-between gap-2">
              <Icon aria-hidden="true" className="size-6" style={{ color }} />
              <span className="rounded-md border bg-muted px-2 py-1 font-mono text-xs">{tag}</span>
            </div>
            <h3 className="mt-4 font-semibold tracking-tight">{title}</h3>
            <p className="mt-1 text-sm">{detail}</p>
            {index < blueprintSteps.length - 1 && (
              <svg aria-hidden="true" className={styles.connector} viewBox="0 0 48 80" preserveAspectRatio="none">
                <path d="M0 0 C32 0 16 80 48 80" fill="none" stroke="currentColor" strokeWidth="2" />
              </svg>
            )}
          </li>
        ))}
      </ol>
    </figure>
  );
}

const footerGroups = [
  ['Product', ['Features', '#features'], ['How it works', '#how'], ['Get started', '#start']],
  ['Workspace', ['Workflows', '/workflows'], ['Runs', '/runs'], ['Dashboard', '/dashboard'], ['Database', '/datasets']],
  ['Help', ['FAQ', '#faq'], ['Log in', '/login'], ['Sign up', '/signup']],
] as const;

const primary = 'h-11 rounded-md bg-foreground px-5 text-sm font-medium normal-case tracking-normal text-background hover:bg-foreground/85';
const secondary = 'h-11 rounded-md bg-background/50 px-5 text-sm';

function HorizonGlow({ dome = false }: { dome?: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none relative overflow-hidden ${styles.glow} ${dome ? styles.dome : styles.horizon}`}
    >
      <div className={`absolute left-1/2 aspect-square -translate-x-1/2 rounded-full ${styles.planet}`} />
    </div>
  );
}

const capabilities = [
  [Workflow, 'Drafts', 'Save changes as you build and reopen your workflow later.'],
  [Timer, 'Schedules', 'Start a workflow on a recurring schedule.'],
  [GitBranch, 'Branching', 'Route data according to a condition.'],
  [Braces, 'Expressions', 'Reference earlier outputs in node settings.'],
  [ListChecks, 'Validation', 'Find disconnected nodes before testing.'],
  [Activity, 'Run history', 'Filter past runs by status and workflow.'],
  [Layers, 'Datasets', 'Collect inputs and expected results for evaluations.'],
  [Play, 'Evaluations', 'Compare two evaluation runs on the same dataset.'],
] as const;

function Capabilities() {
  return (
    <>
      <section id="how" className={`${styles.band} text-center`}>
        <h2 className="mx-auto max-w-4xl text-[clamp(2.4rem,7vw,6rem)]!">One canvas.<br />Every decision.</h2>
        <p className="mx-auto mt-8 max-w-lg text-lg">Build a workflow, run a test and inspect the trace. Select any step to see how its inputs became outputs.</p>
        <HorizonGlow dome />
      </section>
      <section className={`${styles.band} mx-auto max-w-5xl`}>
        <h2 className="text-center">Workflow capabilities</h2>
        <div className="mt-16 grid gap-10 sm:grid-cols-2 md:grid-cols-3 lg:gap-16">
          {capabilities.map(([Icon, name, copy]) => (
            <article key={name}>
              <h3 className="flex items-center gap-2 font-medium"><Icon aria-hidden="true" className="size-5 text-muted-foreground" />{name}</h3>
              <p className="mt-4">{copy}</p>
            </article>
          ))}
        </div>
      </section>
    </>
  );
}

function Examples() {
  return (
    <section className={`${styles.band} grid gap-12 md:grid-cols-2 lg:gap-24`} aria-label="Example workflow inputs">
      {[
        ['Ticket triage', 'The desktop app crashes every time I open a saved project. Can you help me recover my work?', 'Bug branch', 'Issue draft'],
        ['Guide lookup', 'How do I connect the trigger to the next step and check the output after a test run?', 'Guide search', 'Answer with source'],
      ].map(([name, input, step, output]) => (
        <figure key={name}>
          <h3 className="flex items-center gap-2 text-xl font-semibold"><Workflow />{name}</h3>
          <blockquote className="my-6 text-lg leading-relaxed text-muted-foreground italic">“{input}”</blockquote>
          <figcaption className="flex items-center gap-3 text-sm">
            <ArrowRight className="size-9 rounded-full bg-muted p-2" />
            <div>{step}<p>Sample output · {output}</p></div>
          </figcaption>
        </figure>
      ))}
    </section>
  );
}

function StartOptions() {
  return (
    <section id="start" className={styles.band}>
      <h2 className="mx-auto max-w-2xl text-center">Choose how to start your workflow</h2>
      <p className="mx-auto mt-6 max-w-lg text-center">Explore an example or put together your own draft in Workflows.</p>
      <div className="mx-auto mt-10 flex w-fit gap-1 rounded-full border p-1 text-sm">
        <a className="rounded-full bg-muted px-4 py-2" href="#template">Template</a>
        <a className="rounded-full px-4 py-2 hover:bg-muted" href="#blank">Blank canvas</a>
      </div>
      <div className="mt-10 grid gap-6 md:grid-cols-2">
        {[
          ['template', 'Start with a template', 'Try a working example', 'Open Templates', 'Preview the nodes and connections', 'Use the template to create a draft'],
          ['blank', 'Start from scratch', 'Design your own flow', 'Choose New workflow', 'Add a trigger and connect your steps', 'Configure each node and run a test'],
        ].map(([id, name, copy, ...steps]) => (
          <article id={id} key={id} className={`scroll-mt-24 rounded-xl border p-7 target:ring-2 target:ring-ring lg:p-10 ${id === 'blank' ? styles.panel : 'bg-card'}`}>
            <h3 className="font-semibold">{name}</h3>
            <p className="mt-4 text-2xl tracking-tight">{copy}</p>
            <ol className="my-8 list-inside list-decimal space-y-4 border-t pt-6">
              {steps.map(step => <li key={step}>{step}</li>)}
            </ol>
            <Button asChild className="w-full rounded-md" variant={id === 'blank' ? 'outline' : 'ghost'}>
              <Link href="/workflows" className={id === 'template' ? primary : secondary}>Open workflows <ArrowRight /></Link>
            </Button>
          </article>
        ))}
      </div>
    </section>
  );
}

function FAQ() {
  return (
    <section id="faq" className={`${styles.band} grid gap-10 md:grid-cols-2`}>
      <h2>Frequently asked questions</h2>
      <dl className="space-y-9">
        {[
          ['Do I need a model API key?', 'The starter templates use a mock model. You can test the workflow before configuring a model provider.'],
          ['How do I find a failed step?', 'Open Runs, choose the failed run and select the step in the trace to read its error and inspect the input.'],
          ['Can I run my own code?', 'Add a JavaScript node to the canvas and edit the code in its settings panel.'],
          ['Where are my datasets?', 'Choose Database in the Workflows sidebar to open your datasets and review evaluations.'],
        ].map(([question, answer]) => (
          <div key={question}><dt className="font-semibold">{question}</dt><dd className="mt-3 text-muted-foreground">{answer}</dd></div>
        ))}
      </dl>
    </section>
  );
}

function CTA() {
  return (
    <section className={`${styles.band} ${styles.cta} rounded-2xl px-5 py-20 text-center lg:py-28`}>
      <span className="rounded-full border px-3 py-1 text-xs">Get started</span>
      <h2 className="mt-8">Ready to run your first workflow?</h2>
      <p className="mt-6">Open a starter template and follow a sample ticket through every step.</p>
      <div className="mt-8 flex flex-wrap justify-center gap-3">
        <Button asChild className={primary}><Link href="/signup">Get started</Link></Button>
        <Button asChild variant="outline" className={secondary}><Link href="/workflows">Open workflows</Link></Button>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="mt-32 grid grid-cols-2 gap-10 border-t py-12 text-sm sm:grid-cols-3 lg:grid-cols-4">
      <Link href="/" className="flex h-fit items-center gap-2 text-xl font-semibold"><Workflow /> TraceAI</Link>
      {footerGroups.map(([title, ...links]) => (
        <div key={title} className="grid content-start gap-4">
          <strong>{title}</strong>
          {links.map(([label, href]) => <Link key={label} href={href} className="text-muted-foreground hover:underline">{label}</Link>)}
        </div>
      ))}
      <small className="col-span-full mt-10 text-muted-foreground">© TraceAI</small>
    </footer>
  );
}

export default function Home() {
  return (
    <div className={styles.home}>
      <Navbar />
      <main>
        <Hero
          eyebrow="TraceAI workflow studio"
          title="Build AI workflows and trace each decision"
          subtitle="Connect your code and AI models on a visual canvas. Follow the data through each run to see where a step failed and why."
          ctaLabel="Get Started"
          ctaHref="/signup"
        >
          <Button asChild variant="outline" className={secondary}><Link href="/workflows">Open workflows</Link></Button>
          <Link href="#how" className="basis-full pt-2 text-sm text-muted-foreground hover:underline">See how it works</Link>
        </Hero>
        <div className="pointer-events-none relative isolate -mt-32"><HorizonGlow /></div>
        <WorkflowBlueprint />
        <HomeFeatures
          brand="TraceAI"
          tag="Features"
          title={'AI *Workflow*\nObservability'}
          collaboration={{
            title: 'Visual Workflow Automation',
            description: 'Build, test, and refine AI workflows on one canvas without switching tools.',
          }}
          reports={{
            title: 'Live Trace Logs',
            description: 'TraceAI automatically captures structured traces, inputs, outputs, and errors for every run.',
          }}
          integrations={{
            title: 'Tools & HTTP Connectors',
            description: 'Start with a webhook, call an HTTP endpoint, and pass the result to OpenAI or Gemini.',
            tools: ['HTTP', 'OpenAI', 'Gemini', 'Webhooks'],
          }}
          insights={{
            title: 'Latency & Evals',
            description: 'Inspect run timing, token usage, and evaluation trends directly in TraceAI.',
          }}
        />
        <div className="mx-auto mt-16 max-w-7xl px-4 md:px-8 xl:px-12">
          <Overview />
          <SectionGrid />
          <Capabilities />
          <Examples />
          <StartOptions />
          <FAQ />
          <CTA />
          <Footer />
        </div>
      </main>
    </div>
  );
}
