'use client';

import { workflowTemplates } from '@traceai/nodes';
import { WorkflowSidebar } from '@/components/workspace-nav';
import { ThemeToggle } from '@/components/theme-toggle';
import { WorkflowList, WorkflowStats } from '@/components/workflow-list';
import { TemplateShowcase } from '@/components/template-showcase';
import { ChevronRight, LayoutTemplate, Plus, Workflow } from 'lucide-react';
import { Tabs } from 'radix-ui';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import {
  createWorkflow,
  createWorkspace,
  fetchWorkflows,
  fetchWorkspaces,
  type WorkspaceSummary,
} from '@/lib/workflows-api';

const tabStyle = 'flex cursor-pointer items-center gap-2 border-b-2 border-transparent px-1 py-3 text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=active]:border-coral data-[state=active]:font-semibold data-[state=active]:text-foreground';

function Message({ text, retry }: { text: string; retry?: () => void }) {
  return (
    <main className="mx-auto flex max-w-4xl items-center gap-4 p-6 text-sm">
      <p role={retry ? 'alert' : 'status'} className={retry ? 'text-destructive' : 'text-muted-foreground'}>{text}</p>
      {retry && <Button variant="outline" onClick={retry}>Try again</Button>}
    </main>
  );
}

export default function WorkflowsPage() {
  const [tab, setTab] = useState('workflows');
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
    return <Message text={workspaceQuery.error.message} retry={() => void workspaceQuery.refetch()} />;
  }

  if (workspaceQuery.isPending || workflowsQuery.isPending) {
    return <Message text="Loading workflows..." />;
  }

  if (workflowsQuery.isError) {
    return <Message text={workflowsQuery.error.message} retry={() => void workflowsQuery.refetch()} />;
  }

  const workflows = workflowsQuery.data.workflows;
  const pending = createMutation.isPending;

  return (
    <div className="min-h-dvh bg-background text-sm md:pl-52">
      <header className="flex min-h-16 flex-wrap items-center gap-2 border-b bg-card px-4 py-3 sm:gap-4 sm:px-8">
        <WorkflowSidebar />
        <div className="order-last flex min-w-0 basis-full items-center gap-2 sm:order-none sm:flex-1 sm:basis-auto sm:gap-3">
          <span className="min-w-0 truncate text-muted-foreground">{workspace?.name}</span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h1 className="shrink-0 text-base font-semibold tracking-tight">Workflows</h1>
        </div>
        <ThemeToggle />
        <Button
          type="button"
          onClick={() => createMutation.mutate()}
          disabled={pending}
          className="h-9 rounded-md px-3 text-sm font-semibold normal-case tracking-normal"
        >
          <Plus className="hidden sm:block" aria-hidden="true" /> {pending && !createMutation.variables ? 'Creating...' : 'New workflow'}
        </Button>
      </header>
      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-8">
        <WorkflowStats workflows={workflows} asOf={workflowsQuery.dataUpdatedAt} />
        {createMutation.isError && (
          <p role="alert" className="text-sm text-destructive">{createMutation.error.message}</p>
        )}
        <Tabs.Root value={tab} onValueChange={setTab}>
          <Tabs.List aria-label="Workflow library" className="mb-4 flex gap-6 border-b">
            <Tabs.Trigger value="workflows" className={tabStyle}>
              <Workflow aria-hidden="true" className="size-4" /> Workflows
            </Tabs.Trigger>
            <Tabs.Trigger value="templates" className={tabStyle}>
              <LayoutTemplate aria-hidden="true" className="size-4" /> Templates
            </Tabs.Trigger>
          </Tabs.List>
          <Tabs.Content value="workflows" className="outline-ring">
            <WorkflowList workflows={workflows} onTemplates={() => setTab('templates')} />
          </Tabs.Content>
          <Tabs.Content value="templates" className="outline-ring">
            <TemplateShowcase pending={pending} onCreate={(slug) => createMutation.mutate(slug)} />
          </Tabs.Content>
        </Tabs.Root>
      </main>
    </div>
  );
}
