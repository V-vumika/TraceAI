'use client';

import Link from 'next/link';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api';
import { createDataset, fetchDatasets } from '@/lib/datasets-api';
import { fetchWorkspaces } from '@/lib/workflows-api';

function WorkspaceDatasets({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const [name, setName] = useState('');
  const queryKey = ['datasets', workspaceId];
  const list = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => fetchDatasets(workspaceId, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: (page) => page.nextOffset ?? undefined,
    retry: false,
  });
  const create = useMutation({
    mutationFn: (value: string) => createDataset(workspaceId, value),
    retry: false,
    onSuccess: () => {
      setName('');
      void client.invalidateQueries({ queryKey });
    },
  });
  const datasets = list.data?.pages.flatMap((page) => page.datasets) ?? [];

  return (
    <div className="space-y-5">
      <form className="space-y-3 rounded-xl border bg-card p-4" onSubmit={(event) => {
        event.preventDefault();
        if (name.trim() && !create.isPending) create.mutate(name.trim());
      }}>
        <h2 className="font-semibold">New dataset</h2>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid min-w-0 flex-1 gap-2 text-sm font-medium">
            Dataset name
            <Input value={name} required maxLength={100} disabled={create.isPending}
              onChange={(event) => setName(event.target.value)} />
          </label>
          <Button type="submit" disabled={!name.trim() || create.isPending}>
            {create.isPending ? 'Creating…' : 'Create dataset'}
          </Button>
        </div>
        {create.isError && <p role="alert" className="text-sm text-destructive">{create.error.message}</p>}
        {create.data && <p role="status" className="text-sm">Created <Link className="underline" href={`/datasets/${create.data.id}`}>{create.data.name}</Link>.</p>}
      </form>
      {list.isPending && <p role="status" className="text-sm text-muted-foreground">Loading datasets…</p>}
      {list.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {list.error.message}
          <Button type="button" variant="outline" size="sm" onClick={() => void list.refetch()}>Try again</Button>
        </div>
      )}
      {list.isSuccess && !datasets.length && <p className="rounded-xl border p-4 text-sm text-muted-foreground">No datasets in this workspace yet.</p>}
      {datasets.length > 0 && (
        <ul className="divide-y rounded-xl border">
          {datasets.map(({ id, name: datasetName, description }) => (
            <li key={id}>
              <Link href={`/datasets/${id}`} className="block break-words p-4 hover:bg-muted focus-visible:outline-ring">
                <span className="font-medium">{datasetName}</span>
                {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
              </Link>
            </li>
          ))}
        </ul>
      )}
      {list.hasNextPage && (
        <Button type="button" variant="outline" disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>
          {list.isFetchingNextPage ? 'Loading…' : 'Load more datasets'}
        </Button>
      )}
    </div>
  );
}

export default function DatasetsPage() {
  const [selected, setSelected] = useState('');
  const workspaces = useQuery({ queryKey: ['dataset-workspaces'], queryFn: fetchWorkspaces, retry: false });
  const available = workspaces.data?.workspaces ?? [];
  const workspace = available.find(({ id }) => id === selected) ?? available[0];

  return (
    <main className="mx-auto w-full max-w-4xl space-y-6 px-4 py-7 sm:px-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Datasets</h1>
          {available.length === 1 && <p className="mt-1 text-sm text-muted-foreground">{workspace?.name}</p>}
        </div>
        <Button asChild variant="outline"><Link href="/workflows">Workflows</Link></Button>
      </header>
      {workspaces.isPending && <p role="status" className="text-sm text-muted-foreground">Loading workspaces…</p>}
      {workspaces.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {workspaces.error instanceof ApiError && workspaces.error.status === 401
            ? <Link className="underline" href="/login">Sign in to view datasets</Link>
            : <>{workspaces.error.message} <Button type="button" variant="outline" size="sm" onClick={() => void workspaces.refetch()}>Try again</Button></>}
        </div>
      )}
      {available.length > 1 && (
        <label className="grid max-w-xs gap-2 text-sm font-medium">
          Workspace
          <select value={workspace?.id} onChange={(event) => setSelected(event.target.value)}
            className="h-9 rounded-md border border-input bg-background px-3">
            {available.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
      )}
      {workspace && <WorkspaceDatasets key={workspace.id} workspaceId={workspace.id} />}
      {workspaces.isSuccess && !workspace && <p className="text-sm text-muted-foreground">Create a workspace from Workflows to start a dataset.</p>}
    </main>
  );
}
