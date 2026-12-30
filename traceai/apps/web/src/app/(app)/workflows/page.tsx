'use client';

import { workflowTemplates } from '@traceai/nodes';
import { WorkspaceNav } from '@/components/workspace-nav';
import { TemplateShowcase } from '@/components/template-showcase';
import { ArrowUpRight, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { ApiError } from '@/lib/api';
import {
  createWorkflow,
  createWorkspace,
  fetchWorkflows,
  fetchWorkspaces,
  type WorkspaceSummary,
} from '@/lib/workflows-api';

function Message({ text }: { text: string }) {
  return (
    <main className="mx-auto w-full max-w-4xl p-6 text-sm text-muted-foreground">
      {text}
    </main>
  );
}

export default function WorkflowsPage() {
  const router = useRouter();
  const queryClient = useQueryClient();

  // A new user has no workspace yet, so the first visit creates one.
  const workspaceQuery = useQuery({
    queryKey: ['workspaces'],
    queryFn: async (): Promise<WorkspaceSummary[]> => {
      const { workspaces } = await fetchWorkspaces();
      if (workspaces.length > 0) return workspaces;

      const created = await createWorkspace('My Workspace');
      return [
        {
          id: created.workspace.id,
          name: created.workspace.name,
          role: 'owner',
        },
      ];
    },
    staleTime: Infinity,
    retry: false,
  });

  const workspace = workspaceQuery.data?.[0];
  const workspaceId = workspace?.id ?? '';

  const workflowsQuery = useQuery({
    queryKey: ['workflows', workspaceId],
    queryFn: () => fetchWorkflows(workspaceId),
    enabled: workspaceId !== '',
    retry: false,
  });

  const createMutation = useMutation({
    mutationFn: (slug?: string) => {
      const template = workflowTemplates.find((item) => item.slug === slug);
      return createWorkflow(workspaceId, template?.name ?? 'Untitled workflow', slug);
    },
    onSuccess: (data, slug) => {
      void queryClient.invalidateQueries({ queryKey: ['workflows'] });
      const sample = slug ? '?template=' + encodeURIComponent(slug) : '';
      router.push(`/workflows/${data.workflow.id}${sample}`);
    },
  });

  const unauthorized = [workspaceQuery.error, workflowsQuery.error].some(
    (error) => error instanceof ApiError && error.status === 401,
  );

  useEffect(() => {
    if (unauthorized) router.replace('/login');
  }, [unauthorized, router]);

  if (unauthorized) return <Message text="Redirecting to login..." />;

  if (workspaceQuery.isError) {
    return <Message text={workspaceQuery.error.message} />;
  }

  if (workspaceQuery.isPending || workflowsQuery.isPending) {
    return <Message text="Loading workflows..." />;
  }

  if (workflowsQuery.isError) {
    return <Message text={workflowsQuery.error.message} />;
  }

  const workflows = workflowsQuery.data.workflows;
  const blankLabel = workflows.length ? 'New workflow' : 'Blank workflow';

  return (
    <main className="mx-auto w-full max-w-6xl space-y-8 px-4 py-5 sm:px-6 sm:pb-16">
      <WorkspaceNav active="Workflows" />
      <header className="flex flex-col items-center gap-5 py-5 text-center sm:py-9">
        <h1 className="relative text-5xl font-semibold tracking-[-0.065em] sm:text-7xl">
          Workflows
          <svg aria-hidden="true" viewBox="0 0 150 16" className="absolute -right-1 -bottom-3 w-1/2 text-[#e698bc]">
            <path d="M3 13 Q60 -2 146 7" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="5" />
          </svg>
        </h1>
        <p className="max-w-lg text-pretty text-base text-muted-foreground sm:text-lg">
          Connect AI steps on a canvas and trace each decision in {workspace?.name}.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <Button className="h-11 px-5" onClick={() => createMutation.mutate()} disabled={createMutation.isPending}>
            <Plus aria-hidden="true" /> {createMutation.isPending && !createMutation.variables ? 'Creating...' : blankLabel}
          </Button>
          <Button asChild variant="secondary" className="h-11 px-5">
            <Link href="/runs">View runs <ArrowUpRight aria-hidden="true" /></Link>
          </Button>
        </div>
      </header>

      {createMutation.isError && (
        <p role="alert" className="text-sm text-destructive">{createMutation.error.message}</p>
      )}

      {workflows.length > 0 && (
        <section className="space-y-4" aria-labelledby="workspace-title">
          <div className="flex items-center gap-3">
            <h2 id="workspace-title" className="text-xl font-semibold tracking-tight">{workspace?.name}</h2>
            <span className="rounded-full border bg-card px-3 py-1 font-mono text-xs">{workflows.length}</span>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {workflows.map((workflow) => (
              <Link key={workflow.id} href={`/workflows/${workflow.id}`}>
                <Card className="flex-row items-center justify-between bg-muted pr-5 transition-colors hover:bg-secondary">
                  <CardHeader className="min-w-0">
                    <CardTitle className="truncate text-base">{workflow.name}</CardTitle>
                    <CardDescription>
                      Updated {new Date(workflow.updatedAt).toLocaleString()}
                    </CardDescription>
                  </CardHeader>
                  <ArrowUpRight aria-hidden="true" className="size-5 shrink-0" />
                </Card>
              </Link>
            ))}
          </div>
        </section>
      )}

      <TemplateShowcase pending={createMutation.isPending} onCreate={(slug) => createMutation.mutate(slug)} />

      <div className="grid gap-4 sm:grid-cols-2">
        <Link href="/dashboard" className="rounded-2xl border bg-muted p-6 hover:bg-secondary">
          <h2 className="flex items-center justify-between text-lg font-semibold">
            Dashboard <ArrowUpRight className="size-5" aria-hidden="true" />
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">Compare run duration, cost and failure rates across workflows.</p>
        </Link>
        <Link href="/datasets" className="rounded-2xl border bg-muted p-6 hover:bg-secondary">
          <h2 className="flex items-center justify-between text-lg font-semibold">
            Datasets <ArrowUpRight className="size-5" aria-hidden="true" />
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">Save inputs from past runs and check them against a new version.</p>
        </Link>
      </div>
    </main>
  );
}
