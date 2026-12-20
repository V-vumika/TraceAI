'use client';

import Link from 'next/link';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { DatasetEvaluations } from '@/components/dataset-evaluations';
import { DatasetFileImport } from '@/components/dataset-file-import';
import { DatasetItemEditor } from '@/components/dataset-item-editor';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { fetchDataset, fetchDatasetItems, type DatasetItem } from '@/lib/datasets-api';

type Editor = { kind: 'import' } | { kind: 'item'; item?: DatasetItem };

export function DatasetDetails({ datasetId }: { datasetId: string }) {
  const [editor, setEditor] = useState<Editor>();
  const [notice, setNotice] = useState('');
  const opener = useRef<HTMLButtonElement>(null);
  const client = useQueryClient();
  const dataset = useQuery({
    queryKey: ['dataset', datasetId], queryFn: ({ signal }) => fetchDataset(datasetId, signal), retry: false,
  });
  const itemKey = ['dataset-items', datasetId];
  const list = useInfiniteQuery({
    queryKey: itemKey,
    queryFn: ({ pageParam, signal }) => fetchDatasetItems(datasetId, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: (page) => page.nextOffset ?? undefined,
    enabled: dataset.isSuccess,
    retry: false,
  });
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];

  function open(next: Editor, trigger: HTMLButtonElement) {
    opener.current = trigger;
    setNotice('');
    setEditor(next);
  }

  function close() {
    setEditor(undefined);
    requestAnimationFrame(() => opener.current?.focus());
  }

  function saved(message: string) {
    close();
    setNotice(message);
    void client.invalidateQueries({ queryKey: itemKey });
  }

  return (
    <main className="mx-auto w-full max-w-5xl space-y-5 px-4 py-7 sm:px-6">
      <Link className="text-sm underline underline-offset-4" href="/datasets">Back to datasets</Link>
      {dataset.isPending && <p role="status" className="text-sm text-muted-foreground">Loading dataset…</p>}
      {dataset.isError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {dataset.error instanceof ApiError && dataset.error.status === 401
            ? <Link className="underline" href="/login">Sign in to view this dataset</Link>
            : <>{dataset.error.message} <Button type="button" variant="outline" size="sm" onClick={() => void dataset.refetch()}>Try again</Button></>}
        </div>
      )}
      {dataset.data && (
        <>
          <header className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 break-words">
              <h1 className="text-2xl font-semibold tracking-tight">{dataset.data.dataset.name}</h1>
              {dataset.data.dataset.description && <p className="mt-1 text-sm text-muted-foreground">{dataset.data.dataset.description}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" disabled={!!editor}
                onClick={(event) => open({ kind: 'import' }, event.currentTarget)}>Import CSV or JSON</Button>
              <Button type="button" disabled={!!editor}
                onClick={(event) => open({ kind: 'item' }, event.currentTarget)}>Add item</Button>
            </div>
          </header>
          {editor?.kind === 'import' && <DatasetFileImport datasetId={datasetId} onClose={close}
            onSaved={(count) => saved(`Imported ${count} ${count === 1 ? 'item' : 'items'}.`)} />}
          {editor?.kind === 'item' && <DatasetItemEditor datasetId={datasetId} item={editor.item} onClose={close}
            onSaved={() => saved(editor.item ? 'Item updated.' : 'Item added.')} />}
          {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
          {!editor && <DatasetEvaluations datasetId={datasetId} />}
          {list.isPending && <p role="status" className="text-sm text-muted-foreground">Loading items…</p>}
          {list.isError && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
              {list.error.message}
              <Button type="button" variant="outline" size="sm" onClick={() => void list.refetch()}>Try again</Button>
            </div>
          )}
          {list.isSuccess && !items.length && <p className="rounded-xl border p-4 text-sm text-muted-foreground">No items yet. Add an item or import a file.</p>}
          {items.length > 0 && (
            <section aria-label="Dataset items" className="overflow-x-auto rounded-xl border">
              <table className="w-full min-w-[32rem] table-fixed text-left text-sm">
                <thead className="border-b bg-muted/60"><tr>
                  <th scope="col" className="p-3 font-medium">Input</th>
                  <th scope="col" className="p-3 font-medium">Expected output</th>
                  <th scope="col" className="p-3 font-medium">Tags</th>
                  <th scope="col" className="w-24 p-3 font-medium">Actions</th>
                </tr></thead>
                <tbody className="divide-y">
                  {items.map((item, index) => (
                    <tr key={item.id}>
                      <td className="p-3"><p className="truncate font-mono text-xs">{JSON.stringify(item.input)}</p></td>
                      <td className="p-3"><p className="truncate font-mono text-xs">{item.hasExpectedOutput ? JSON.stringify(item.expectedOutput) : '—'}</p></td>
                      <td className="p-3"><p className="truncate text-xs">{item.tags.join(', ') || '—'}</p></td>
                      <td className="p-3">
                        <Button type="button" size="sm" variant="outline" aria-label={`Edit item ${index + 1}`} disabled={!!editor}
                          onClick={(event) => open({ kind: 'item', item }, event.currentTarget)}>Edit</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          {list.hasNextPage && <Button type="button" variant="outline" disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>
            {list.isFetchingNextPage ? 'Loading…' : 'Load more items'}
          </Button>}
        </>
      )}
    </main>
  );
}
