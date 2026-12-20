'use client';

import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { addDatasetSource, createDataset, fetchDatasets, type DatasetSource } from '@/lib/datasets-api';

export function RunAddToDataset({ workspaceId, source, canMarkExpected }: {
  workspaceId: string;
  source: DatasetSource;
  canMarkExpected: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const datasetLabelId = useId();
  const [open, setOpen] = useState(false);
  const [datasetId, setDatasetId] = useState('');
  const [name, setName] = useState('');
  const [markExpected, setMarkExpected] = useState(false);
  const [savedTo, setSavedTo] = useState<{ id: string; name: string }>();
  const client = useQueryClient();
  const queryKey = ['datasets', workspaceId];
  const list = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => fetchDatasets(workspaceId, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: (page) => page.nextOffset ?? undefined,
    enabled: open,
    retry: false,
  });
  const datasets = list.data?.pages.flatMap((page) => page.datasets) ?? [];
  const selected = datasets.find((dataset) => dataset.id === datasetId);
  const canCreate = list.isSuccess && datasets.length === 0;
  const create = useMutation({
    mutationFn: () => createDataset(workspaceId, name.trim()),
    retry: false,
    onSuccess: (dataset) => {
      client.setQueryData(queryKey, { pages: [{ datasets: [dataset], nextOffset: null }], pageParams: [0] });
      setDatasetId(dataset.id);
      void client.invalidateQueries({ queryKey });
    },
  });
  const save = useMutation({
    mutationFn: (dataset: NonNullable<typeof selected>) =>
      addDatasetSource(dataset.id, source, canMarkExpected && markExpected),
    retry: false,
    onSuccess: (_, dataset) => {
      setSavedTo(dataset);
      void client.invalidateQueries({ queryKey: ['dataset-items', dataset.id] });
      dialog.current?.close();
    },
  });
  const pending = create.isPending || save.isPending;

  return (
    <>
      <Button type="button" variant="outline" size="sm" aria-haspopup="dialog"
        onClick={() => { dialog.current?.showModal(); setOpen(true); setSavedTo(undefined); }}>
        Add to dataset
      </Button>
      {savedTo && <span role="status" className="break-words text-sm text-muted-foreground">
        Added to <Link href={`/datasets/${savedTo.id}`} className="underline underline-offset-4">{savedTo.name}</Link>.
      </span>}
      <dialog
        ref={dialog}
        aria-labelledby={titleId}
        onCancel={(event) => { if (pending) event.preventDefault(); }}
        onClose={() => {
          setOpen(false);
          setDatasetId('');
          setName('');
          setMarkExpected(false);
          create.reset();
          save.reset();
        }}
        className="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border bg-background p-5 text-foreground shadow-lg backdrop:bg-black/50"
      >
        <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault();
          if (pending) return;
          if (selected) save.mutate(selected);
          else if (canCreate && name.trim()) create.mutate();
        }}>
          <h2 id={titleId} className="text-lg font-semibold">Add {'stepIds' in source ? 'failed step' : 'run'} to dataset</h2>
          {list.isPending && <p role="status" className="text-sm text-muted-foreground">Loading datasets…</p>}
          {list.isError && (
            <div className="space-y-2">
              <p role="alert" className="text-sm text-destructive">{list.error.message}</p>
              <Button type="button" size="sm" variant="outline" disabled={list.isFetching}
                onClick={() => void list.refetch()}>Retry datasets</Button>
            </div>
          )}
          {canCreate && (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">Create your first dataset to save this example.</p>
              <Label htmlFor={datasetLabelId}>Dataset name</Label>
              <Input id={datasetLabelId} value={name} maxLength={100} required disabled={pending}
                onChange={(event) => setName(event.currentTarget.value)} />
            </div>
          )}
          {datasets.length > 0 && (
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor={datasetLabelId}>Dataset</Label>
                <select id={datasetLabelId} value={datasetId} required disabled={pending}
                  onChange={(event) => setDatasetId(event.currentTarget.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
                  <option value="">Choose a dataset</option>
                  {datasets.map((dataset) => <option key={dataset.id} value={dataset.id}>{dataset.name}</option>)}
                </select>
                {list.hasNextPage && (
                  <Button type="button" size="sm" variant="outline" disabled={list.isFetching || pending}
                    onClick={() => void list.fetchNextPage()}>
                    {list.isFetchingNextPage ? 'Loading…' : 'Load more datasets'}
                  </Button>
                )}
              </div>
              {canMarkExpected ? (
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-0.5 size-4" checked={markExpected} disabled={pending}
                    onChange={(event) => setMarkExpected(event.currentTarget.checked)} />
                  Use the recorded output as the expected output
                </label>
              ) : <p className="text-sm text-muted-foreground">There is no recorded output to use as the expectation.</p>}
            </div>
          )}
          {(create.error || save.error) && (
            <p role="alert" className="text-sm text-destructive">{(create.error ?? save.error)?.message}</p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={pending} onClick={() => dialog.current?.close()}>Cancel</Button>
            {canCreate ? (
              <Button type="submit" disabled={pending || !name.trim()}>{pending ? 'Creating…' : 'Create dataset'}</Button>
            ) : (
              <Button type="submit" disabled={pending || !selected}>{pending ? 'Adding…' : 'Add item'}</Button>
            )}
          </div>
        </form>
      </dialog>
    </>
  );
}
