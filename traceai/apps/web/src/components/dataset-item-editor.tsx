'use client';

import Link from 'next/link';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { datasetTags, parseDatasetJson } from '@/lib/dataset-import';
import { createDatasetItem, updateDatasetItem, type DatasetItem } from '@/lib/datasets-api';

const textarea = 'w-full rounded-md border border-input bg-background p-2 font-mono text-sm focus-visible:ring-2 focus-visible:ring-ring';

function readJson(form: FormData, field: string, label: string) {
  try {
    return parseDatasetJson(String(form.get(field) ?? ''));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Enter valid JSON for ${label}.`);
    throw error;
  }
}

export function DatasetItemEditor({ datasetId, item, onClose, onSaved }: {
  datasetId: string;
  item: DatasetItem | undefined;
  onClose: () => void;
  onSaved: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const fieldId = useId();
  const [hasExpected, setHasExpected] = useState(item?.hasExpectedOutput ?? false);
  useEffect(() => heading.current?.focus(), []);
  const save = useMutation({
    mutationFn: async (form: FormData) => {
      const values = {
        input: readJson(form, 'input', 'input'),
        tags: datasetTags(readJson(form, 'tags', 'tags')),
        ...(hasExpected ? { expectedOutput: readJson(form, 'expected', 'expected output') } : {}),
      };
      if (!item) return createDatasetItem(datasetId, values);
      return updateDatasetItem(datasetId, item.id, {
        ...values,
        ...(!hasExpected && item.hasExpectedOutput ? { clearExpectedOutput: true as const } : {}),
      });
    },
    retry: false,
    onSuccess: onSaved,
  });

  return (
    <form className="space-y-4 rounded-xl border bg-card p-4 sm:p-5" onSubmit={(event) => {
      event.preventDefault();
      if (!save.isPending) save.mutate(new FormData(event.currentTarget));
    }}>
      <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold">{item ? 'Edit item' : 'Add item'}</h2>
      <fieldset className="space-y-4" disabled={save.isPending}>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid min-w-0 content-start gap-2 text-sm font-medium">
            <label htmlFor={`${fieldId}-input`}>Input (JSON)</label>
            <textarea id={`${fieldId}-input`} required name="input" rows={6} className={textarea}
              placeholder={'{"ticket":"Cannot sign in"}'} defaultValue={item && JSON.stringify(item.input, null, 2)} />
          </div>
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input type="checkbox" checked={hasExpected} onChange={(event) => setHasExpected(event.target.checked)} />
              Set expected output
            </label>
            <div className="grid gap-2 text-sm">
              <label htmlFor={`${fieldId}-expected`}>Expected output (JSON)</label>
              <textarea id={`${fieldId}-expected`} name="expected" required={hasExpected} disabled={!hasExpected} rows={5}
                className={`${textarea} disabled:opacity-50`}
                placeholder="null" defaultValue={item?.hasExpectedOutput ? JSON.stringify(item.expectedOutput, null, 2) : ''} />
            </div>
          </div>
        </div>
        <div className="grid gap-2 text-sm font-medium">
          <label htmlFor={`${fieldId}-tags`}>Tags (JSON array)</label>
          <textarea id={`${fieldId}-tags`} required name="tags" rows={2} className={textarea} defaultValue={JSON.stringify(item?.tags ?? [])} />
        </div>
      </fieldset>
      {item?.hasActualOutput && (
        <section className="space-y-2">
          <h3 className="text-sm font-medium">Recorded output</h3>
          <pre className="max-h-48 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(item.actualOutput, null, 2)}</pre>
        </section>
      )}
      {item?.sourceRunId && (
        <Link className="text-sm underline underline-offset-4" href={`/runs/${item.sourceRunId}`}>
          {item.sourceStepId ? 'View run containing this step' : 'View source run'}
        </Link>
      )}
      {save.isError && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>Cancel</Button>
        <Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save item'}</Button>
      </div>
    </form>
  );
}
