'use client';

import { WorkspaceNav } from '@/components/workspace-nav';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api';
import { fetchRuns } from '@/lib/runs-api';
import { fetchWorkflows, fetchWorkspaces } from '@/lib/workflows-api';

const statuses: Record<string, { label: string; color: string }> = {
  queued: { label: 'Queued', color: 'bg-muted text-muted-foreground' },
  running: { label: 'Running', color: 'bg-blue-100 text-blue-800' },
  waiting: { label: 'Waiting', color: 'bg-amber-100 text-amber-900' },
  succeeded: { label: 'Succeeded', color: 'bg-secondary text-primary' },
  failed: { label: 'Failed', color: 'bg-destructive/10 text-destructive' },
  cancelled: { label: 'Cancelled', color: 'bg-muted text-muted-foreground' },
  timed_out: { label: 'Timed out', color: 'bg-destructive/10 text-destructive' },
};

const selectStyle = 'h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring';
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const usdFormat = new Intl.NumberFormat(undefined, {
  style: 'currency', currency: 'USD', maximumFractionDigits: 6,
});
const durationFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

function loginPath() {
  const search = window.location.search;
  return search ? `/login?${new URLSearchParams({ runs: search.slice(1) })}` : '/login';
}

function durationLabel(ms: number | null) {
  if (ms === null) return '—';
  if (ms < 1_000) return `${durationFormat.format(ms)} ms`;
  return `${durationFormat.format(ms / 1_000)} s`;
}

function costLabel(cost: number | null) {
  if (cost === null) return '—';
  if (cost > 0 && cost < 0.000001) return '<$0.000001';
  return usdFormat.format(cost);
}

function linkedRunFilters(params: Pick<URLSearchParams, 'get'>) {
  const filters = new URLSearchParams();
  const workflowId = z.uuid().safeParse(params.get('workflowId'));
  const status = params.get('status');
  const from = z.iso.datetime().safeParse(params.get('from'));
  const to = z.iso.datetime().safeParse(params.get('to'));
  if (workflowId.success) filters.set('workflowId', workflowId.data);
  if (status && Object.hasOwn(statuses, status)) filters.set('status', status);
  if (from.success && to.success && Date.parse(from.data) < Date.parse(to.data)) {
    filters.set('from', from.data);
    filters.set('to', to.data);
  }
  return filters.toString();
}

function dateField(timestamp: string | null, end: boolean) {
  if (!timestamp) return '';
  const local = new Date(Date.parse(timestamp) - (end ? 1 : 0));
  const year = String(local.getFullYear()).padStart(4, '0');
  const month = String(local.getMonth() + 1).padStart(2, '0');
  const day = String(local.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function runFilters(form: HTMLFormElement, linked: URLSearchParams) {
  const values = new FormData(form);
  const query = new URLSearchParams();
  for (const key of ['workflowId', 'status', 'minCost', 'maxCost', 'q']) {
    const value = values.get(key);
    if (typeof value === 'string' && value.trim()) query.set(key, value.trim());
  }
  for (const key of ['from', 'to']) {
    const value = values.get(key);
    if (typeof value === 'string' && value) {
      const linkedTimestamp = linked.get(key);
      if (linkedTimestamp && value === dateField(linkedTimestamp, key === 'to')) {
        query.set(key, linkedTimestamp);
        continue;
      }
      const date = new Date(`${value}T00:00:00`);
      if (key === 'to') date.setDate(date.getDate() + 1);
      query.set(key, date.toISOString());
    }
  }
  for (const [field, key] of [['minDuration', 'minDurationMs'], ['maxDuration', 'maxDurationMs']] as const) {
    const value = values.get(field);
    if (typeof value === 'string' && value) query.set(key, String(Number(value) * 1_000));
  }
  return query.toString();
}

function WorkspaceRuns({ workspaceId, initialFilters }: { workspaceId: string; initialFilters: string }) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [filters, setFilters] = useState(initialFilters);
  const [formDefaults, setFormDefaults] = useState(initialFilters);
  const linked = new URLSearchParams(formDefaults);
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const workflows = useQuery({
    queryKey: ['workflows', workspaceId], queryFn: () => fetchWorkflows(workspaceId), retry: false,
  });
  const runs = useQuery({
    queryKey: ['runs', workspaceId, filters, cursor],
    queryFn: ({ signal }) => fetchRuns(workspaceId, filters, cursor, signal),
    retry: false,
  });
  const nextCursor = runs.data?.nextCursor;
  const unauthorized = [workflows.error, runs.error].some((error) => error instanceof ApiError && error.status === 401);
  useEffect(() => {
    if (unauthorized) router.replace(loginPath());
  }, [unauthorized, router]);

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = runFilters(event.currentTarget, linked);
    if (next === filters && !cursor) void runs.refetch();
    setFilters(next);
    setCursors([]);
  }

  if (unauthorized) return <p role="status">Redirecting to login…</p>;

  return (
    <div className="space-y-5">
      <form key={formDefaults} ref={form} onSubmit={apply} className="space-y-4 rounded-2xl border bg-muted p-4 sm:p-5">
        <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="grid gap-1.5 text-sm font-medium">
            Workflow
            <select name="workflowId" className={selectStyle} defaultValue={linked.get('workflowId') ?? ''}
              disabled={workflows.isPending || workflows.isError}>
              <option value="">All workflows</option>
              {linked.has('workflowId') && (
                <option value={linked.get('workflowId') ?? ''}>
                  {workflows.data?.workflows.find(({ id }) => id === linked.get('workflowId'))?.name ?? 'Linked workflow'}
                </option>
              )}
              {workflows.data?.workflows.filter(({ id }) => id !== linked.get('workflowId'))
                .map((workflow) => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}
            </select>
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Status
            <select name="status" className={selectStyle} defaultValue={linked.get('status') ?? ''}>
              <option value="">All statuses</option>
              {Object.entries(statuses).map(([value, status]) => <option key={value} value={value}>{status.label}</option>)}
            </select>
          </label>
          {[
            { label: 'From date', name: 'from', type: 'date' },
            { label: 'Through date', name: 'to', type: 'date' },
            { label: 'Min cost (USD)', name: 'minCost', type: 'number' },
            { label: 'Max cost (USD)', name: 'maxCost', type: 'number' },
            { label: 'Min duration (s)', name: 'minDuration', type: 'number' },
            { label: 'Max duration (s)', name: 'maxDuration', type: 'number' },
          ].map(({ label, name, type }) => (
            <label key={name} className="grid min-w-0 gap-1.5 text-sm font-medium">
              {label}
              <Input name={name} type={type} {...(type === 'number'
                ? { min: 0, step: 'any' }
                : { max: '9999-12-31', defaultValue: dateField(linked.get(name), name === 'to') })}
              className="h-9" />
            </label>
          ))}
        </div>
        {workflows.isError && <p role="alert" className="text-sm text-destructive">Could not load workflows.</p>}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <label className="grid w-full gap-1.5 text-sm font-medium sm:max-w-md sm:flex-1">
            Error text
            <Input name="q" type="search" placeholder="e.g. timed out" maxLength={200} className="h-9" />
          </label>
          <div className="ml-auto flex gap-2">
            <Button type="button" variant="outline" onClick={() => {
              form.current?.reset();
              setFormDefaults('');
              setFilters('');
              setCursors([]);
            }}>Clear filters</Button>
            <Button type="submit">Apply filters</Button>
          </div>
        </div>
      </form>

      {runs.isPending ? (
        <p role="status" className="rounded-xl border p-6 text-sm text-muted-foreground">Loading runs…</p>
      ) : runs.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border p-5 text-sm">
          <span>{runs.error.message}</span>
          <Button variant="outline" onClick={() => void runs.refetch()}>Try again</Button>
        </div>
      ) : (
        <section aria-label="Run results" aria-busy={runs.isFetching} className="space-y-3">
          <div className="flex flex-wrap justify-between gap-2 text-sm text-muted-foreground">
            <p role="status">
              {`${runs.data.runs.length} ${runs.data.runs.length === 1 ? 'run' : 'runs'}${cursor || nextCursor ? ' on this page' : ''}`}
            </p>
            {!runs.data.costsAvailable && <p role="status">Recorded costs are temporarily unavailable.</p>}
          </div>
          {runs.data.runs.length === 0 ? (
            <p className="rounded-xl border p-6 text-sm text-muted-foreground">
              {filters ? 'No runs match these filters.' : 'No runs in this workspace yet.'}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-2xl border bg-card">
              <table className="w-full min-w-[40rem] text-left text-sm">
                <thead className="border-b bg-muted/60 text-xs uppercase tracking-wider text-muted-foreground">
                  <tr>
                    {['Workflow', 'Run ID', 'Status', 'Created', 'Duration', 'Est. cost'].map((column) => (
                      <th key={column} scope="col" className="whitespace-nowrap px-4 py-3 font-medium last:text-right">{column}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {runs.data.runs.map((run) => (
                    <tr key={run.id} className="border-b transition-colors last:border-0 hover:bg-accent/60">
                      <td className="px-4 py-3 font-medium">{run.workflowName}</td>
                      <td className="px-4 py-3">
                        <Link href={`/runs/${run.id}`} title={run.id} aria-label={`Open run ${run.id}`}
                          className="font-mono text-xs text-blue-800 hover:underline hover:underline-offset-4">
                          {run.id.slice(0, 8)}
                        </Link>
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex whitespace-nowrap items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium before:size-1.5 before:rounded-full before:bg-current ${statuses[run.status]?.color ?? 'bg-muted text-muted-foreground'}`}>
                          {statuses[run.status]?.label ?? run.status}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">
                        <time dateTime={run.createdAt}>{dateFormat.format(new Date(run.createdAt))}</time>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-xs tabular-nums" title={run.durationMs === null ? 'Run has not finished' : undefined}>
                        {durationLabel(run.durationMs)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-right font-mono text-xs tabular-nums" title={run.costUsd === null ? 'No recorded estimate' : undefined}>
                        {costLabel(run.costUsd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
      {(cursor || nextCursor) && (
        <nav aria-label="Runs pagination" className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
          <p className="text-sm text-muted-foreground">Page {cursors.length + 1}</p>
          <div className="flex gap-2">
            <Button variant="outline" disabled={!cursor} onClick={() => setCursors((history) => history.slice(0, -1))}>
              Previous
            </Button>
            <Button variant="outline" disabled={!nextCursor || runs.isFetching || runs.isError}
              onClick={() => { if (nextCursor) setCursors((history) => [...history, nextCursor]); }}>
              Next
            </Button>
          </div>
        </nav>
      )}
    </div>
  );
}

function RunsPageContent({ params }: { params: Pick<URLSearchParams, 'get'> }) {
  const router = useRouter();
  const requestedWorkspace = params.get('workspaceId');
  const [selectedWorkspace, setSelectedWorkspace] = useState('');
  const workspaces = useQuery({ queryKey: ['run-workspaces'], queryFn: fetchWorkspaces, retry: false });
  const available = workspaces.data?.workspaces ?? [];
  const workspace = available.find(({ id }) => id === (selectedWorkspace || requestedWorkspace)) ?? available[0];
  const initialFilters = workspace?.id === requestedWorkspace ? linkedRunFilters(params) : '';
  const unauthorized = workspaces.error instanceof ApiError && workspaces.error.status === 401;
  useEffect(() => {
    if (unauthorized) router.replace(loginPath());
  }, [unauthorized, router]);

  return (
    <main className="mx-auto w-full max-w-6xl space-y-6 px-4 py-7 sm:px-6">
      <WorkspaceNav active="Runs" />
      <header className="flex flex-wrap items-center justify-between gap-3 py-3">
        <div>
          <h1 className="text-4xl font-semibold tracking-tight">Runs</h1>
          {workspace && available.length === 1 && <p className="mt-1 text-sm text-muted-foreground">{workspace.name}</p>}
        </div>
        <Button asChild variant="secondary"><Link href="/workflows">Workflows</Link></Button>
      </header>
      {available.length > 1 && (
        <label className="grid w-full max-w-xs gap-1.5 text-sm font-medium">
          Workspace
          <select className={selectStyle} value={workspace?.id} onChange={(event) => setSelectedWorkspace(event.target.value)}>
            {available.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
      )}
      {unauthorized ? <p role="status">Redirecting to login…</p>
        : workspaces.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading workspaces…</p>
          : workspaces.isError ? <p role="alert" className="text-sm text-destructive">{workspaces.error.message}</p>
            : workspace ? <WorkspaceRuns key={workspace.id} workspaceId={workspace.id} initialFilters={initialFilters} />
              : <p className="rounded-xl border p-6 text-sm text-muted-foreground">Create a workspace from Workflows to see its runs here.</p>}
    </main>
  );
}

function RunsPageWithLink() {
  const params = useSearchParams();
  return <RunsPageContent key={params.toString()} params={params} />;
}

export default function RunsPage() {
  return (
    <Suspense fallback={<p role="status">Loading runs…</p>}>
      <RunsPageWithLink />
    </Suspense>
  );
}
