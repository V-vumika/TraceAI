'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { MetricsChart } from '@/components/metrics-chart';
import { NodeRankings } from '@/components/node-rankings';
import { ApiError } from '@/lib/api';
import { metricWindow, type DashboardPeriod } from '@/lib/metric-series';
import type { MetricsMode } from '@/lib/metrics-api';
import { fetchWorkflows, fetchWorkspaces, type WorkspaceSummary } from '@/lib/workflows-api';

const selectStyle = 'min-w-0 rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring';
const filterSelectStyle = `h-9 w-full ${selectStyle}`;

function WorkspaceDashboard({ workspaceId, workspaceControl }: { workspaceId: string; workspaceControl: React.ReactNode }) {
  const client = useQueryClient();
  const [period, setPeriod] = useState<DashboardPeriod>('7d');
  const [mode, setMode] = useState<MetricsMode>('production');
  const [workflowId, setWorkflowId] = useState('');
  const [costGroup, setCostGroup] = useState<'time' | 'workflow' | 'model'>('time');
  const [now, setNow] = useState(() => Date.now());
  const window = metricWindow(period, now);
  const workflows = useQuery({
    queryKey: ['workflows', workspaceId],
    queryFn: () => fetchWorkflows(workspaceId),
    retry: false,
  });
  const workflowNames = useMemo(() => new Map(
    (workflows.data?.workflows ?? []).map(({ id, name }) => [id, name]),
  ), [workflows.data]);
  const chartProps = { workspaceId, mode, workflowId: mode === 'external' ? '' : workflowId, window };

  function refresh() {
    const time = Date.now();
    setNow(time);
    if (metricWindow(period, time).to === window.to) {
      void client.invalidateQueries({ queryKey: ['dashboard-metric', workspaceId] });
    }
  }

  return (
    <>
      <section aria-label="Dashboard filters" className="rounded-xl border bg-card p-4 shadow-sm sm:p-5">
        <div className="grid items-end gap-4 sm:grid-cols-2 lg:grid-cols-[1fr_1.2fr_1fr_1fr_auto]">
          {workspaceControl}
          <label className="grid min-w-0 gap-1.5 text-sm font-medium">
            Workflow
            <select className={filterSelectStyle} value={mode === 'external' ? '' : workflowId}
              disabled={workflows.isPending || workflows.isError || mode === 'external'}
              onChange={(event) => setWorkflowId(event.target.value)}>
              <option value="">All workflows</option>
              {workflows.data?.workflows.map((workflow) => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}
            </select>
          </label>
          <label className="grid min-w-0 gap-1.5 text-sm font-medium">
            Run mode
            <select className={filterSelectStyle} value={mode} onChange={(event) => setMode(event.target.value as MetricsMode)}>
              <option value="production">Production</option>
              <option value="test">Test</option>
              <option value="external">External</option>
            </select>
          </label>
          <label className="grid min-w-0 gap-1.5 text-sm font-medium">
            Time range
            <select className={filterSelectStyle} value={period} onChange={(event) => {
              setPeriod(event.target.value as DashboardPeriod);
              setNow(Date.now());
            }}>
              <option value="24h">Last 24 hours</option>
              <option value="7d">Last 7 days</option>
              <option value="30d">Last 30 days</option>
            </select>
          </label>
          <Button type="button" variant="outline" size="lg" onClick={refresh}>Refresh</Button>
        </div>
        {workflows.isError && <p role="alert" className="mt-3 text-sm text-destructive">Could not load workflow names.</p>}
      </section>
      <div className="flex flex-wrap justify-between gap-2 px-0.5 text-xs text-muted-foreground">
        <p>{window.groupBy === 'hour' ? 'Hourly' : 'Daily'} buckets · UTC</p>
        <p>Cost in USD</p>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <MetricsChart {...chartProps} title="Runs" metrics={['runs']} />
        <MetricsChart {...chartProps} title="Success rate" metrics={['success_rate']} />
        <MetricsChart {...chartProps} title="Run latency" metrics={['p50', 'p95', 'p99']} />
        <MetricsChart {...chartProps} title="Token usage" metrics={['input_tokens', 'output_tokens']} />
        <MetricsChart {...chartProps} title="Estimated cost" metrics={['cost_usd']}
          className="lg:col-span-2" costGroup={costGroup} workflowNames={workflowNames}
          controls={
            <label className="flex shrink-0 items-center gap-2 whitespace-nowrap text-xs text-muted-foreground">
              Group by
              <select className={`h-8 ${selectStyle}`} value={costGroup}
                onChange={(event) => setCostGroup(event.target.value as typeof costGroup)}>
                <option value="time">Time</option>
                <option value="workflow">Workflow</option>
                <option value="model">Model</option>
              </select>
            </label>
          } />
      </div>
      <NodeRankings {...chartProps} workflowNames={workflowNames} />
    </>
  );
}

export default function DashboardPage() {
  const router = useRouter();
  const [workspaceId, setWorkspaceId] = useState('');
  const workspaces = useQuery({ queryKey: ['dashboard-workspaces'], queryFn: fetchWorkspaces, retry: false });
  const available = workspaces.data?.workspaces ?? [];
  const workspace = available.find(({ id }) => id === workspaceId) ?? available[0];
  const unauthorized = workspaces.error instanceof ApiError && workspaces.error.status === 401;
  useEffect(() => {
    if (unauthorized) router.replace('/login');
  }, [unauthorized, router]);

  return (
    <main className="mx-auto w-full max-w-6xl space-y-4 px-4 py-7 sm:px-6">
      <header className="flex flex-wrap items-center justify-between gap-3 pb-2">
        <h1 className="text-3xl font-semibold tracking-tight">Dashboard</h1>
        <nav aria-label="Workspace navigation" className="flex gap-2">
          <Button asChild variant="outline"><Link href="/workflows">Workflows</Link></Button>
          <Button asChild variant="outline"><Link href="/runs">Runs</Link></Button>
        </nav>
      </header>
      {unauthorized ? <p role="status">Redirecting to login…</p>
        : workspaces.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading workspaces…</p>
        : workspaces.isError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border p-4 text-sm">
            Could not load workspaces.
            <Button variant="outline" onClick={() => void workspaces.refetch()}>Try again</Button>
          </div>
        ) : workspace ? (
          <WorkspaceDashboard key={workspace.id} workspaceId={workspace.id} workspaceControl={
            <label className="grid min-w-0 gap-1.5 text-sm font-medium">
              Workspace
              <select className={filterSelectStyle} value={workspace.id} onChange={(event) => setWorkspaceId(event.target.value)}>
                {available.map(({ id, name }: WorkspaceSummary) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
          } />
        ) : (
          <p className="rounded-xl border p-5 text-sm">Create a workspace in <Link href="/workflows" className="underline">Workflows</Link> to see its metrics.</p>
        )}
    </main>
  );
}
