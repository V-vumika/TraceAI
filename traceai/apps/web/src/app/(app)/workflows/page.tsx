'use client';

import { workflowTemplates } from '@traceai/nodes';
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
    <main className="mx-auto w-full max-w-4xl space-y-6 p-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Workflows</h1>
          <p className="text-sm text-muted-foreground">
            {workspace?.name} · build, run and trace your automations.
          </p>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button asChild variant="outline"><Link href="/dashboard">Dashboard</Link></Button>
          <Button asChild variant="outline"><Link href="/runs">Runs</Link></Button>
          <Button asChild variant="outline"><Link href="/datasets">Datasets</Link></Button>
          <Button onClick={() => createMutation.mutate()} disabled={createMutation.isPending}>
            {createMutation.isPending && !createMutation.variables ? 'Creating...' : blankLabel}
          </Button>
        </div>
      </div>

      {createMutation.isError && (
        <p role="alert" className="text-sm text-destructive">
          {createMutation.error.message}
        </p>
      )}

      {workflows.length === 0 ? (
        <section aria-labelledby="starter-title" className="space-y-4">
          <div>
            <h2 id="starter-title" className="text-lg font-semibold">Start from a template</h2>
            <p className="text-sm text-muted-foreground">
              Open an editable draft, then choose Test run. Sample data and a mock model are ready. No API key needed.
            </p>
          </div>
          <div className="grid gap-4 md:grid-cols-3">
            {workflowTemplates.map(({ slug, name, description }) => (
              <Card key={slug} className="flex flex-col justify-between">
                <CardHeader>
                  <CardTitle>{name}</CardTitle>
                  <CardDescription>{description}</CardDescription>
                </CardHeader>
                <Button
                  className="mx-6"
                  disabled={createMutation.isPending}
                  onClick={() => createMutation.mutate(slug)}
                >
                  {createMutation.isPending && createMutation.variables === slug
                    ? 'Creating...'
                    : 'Use ' + name}
                </Button>
              </Card>
            ))}
          </div>
        </section>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {workflows.map((workflow) => (
            <Link key={workflow.id} href={`/workflows/${workflow.id}`}>
              <Card className="transition-colors hover:bg-muted">
                <CardHeader>
                  <CardTitle className="text-base">{workflow.name}</CardTitle>
                  <CardDescription>
                    Updated {new Date(workflow.updatedAt).toLocaleString()}
                  </CardDescription>
                </CardHeader>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </main>
  );
}
