'use client';

import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { importDatasetItems } from '@/lib/datasets-api';
import {
  defaultMapping, importByteLimit, mapDatasetImport, readDatasetImport, type ColumnMapping, type ImportFile,
} from '@/lib/dataset-import';

const columns = [
  ['input', 'Input field'], ['expectedOutput', 'Expected output field'], ['tags', 'Tags field'],
] as const;

export function DatasetFileImport({ datasetId, onClose, onSaved }: {
  datasetId: string;
  onClose: () => void;
  onSaved: (count: number) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const mappingId = useId();
  const [file, setFile] = useState<ImportFile>();
  const [mapping, setMapping] = useState<ColumnMapping>(defaultMapping([]));
  const [fileError, setFileError] = useState('');
  const [reading, setReading] = useState(false);
  useEffect(() => heading.current?.focus(), []);

  const save = useMutation({
    mutationFn: (body: string) => importDatasetItems(datasetId, body),
    retry: false,
    onSuccess: ({ imported }) => onSaved(imported),
  });
  const prepared = useMemo(() => {
    if (!file || !mapping.input) return;
    try {
      const items = mapDatasetImport(file, mapping);
      const body = JSON.stringify({ items });
      if (new TextEncoder().encode(body).byteLength > importByteLimit) {
        throw new Error('Mapped items exceed 1 MiB. Import a smaller file.');
      }
      return { items, body };
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Unable to map the file.' };
    }
  }, [file, mapping]);

  async function selectFile(selected?: File) {
    setFile(undefined);
    setFileError('');
    save.reset();
    if (!selected) return;
    const extension = selected.name.split('.').pop()?.toLowerCase();
    if (extension !== 'csv' && extension !== 'json') {
      setFileError('Choose a .csv or .json file.');
      return;
    }
    if (selected.size > importByteLimit) {
      setFileError('Choose a file up to 1 MiB.');
      return;
    }
    setReading(true);
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer());
      const parsed = readDatasetImport(text, extension);
      setMapping(defaultMapping(parsed.columns));
      setFile(parsed);
    } catch (error) {
      setFileError(error instanceof SyntaxError ? 'The file contains invalid JSON.'
        : error instanceof TypeError ? 'The file must use UTF-8 text.'
        : error instanceof Error ? error.message : 'Unable to read the file.');
    } finally {
      setReading(false);
    }
  }

  return (
    <form className="space-y-4 rounded-xl border bg-card p-4 sm:p-5" onSubmit={(event) => {
      event.preventDefault();
      if (prepared?.body && !save.isPending) save.mutate(prepared.body);
    }}>
      <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold">Import items</h2>
      <label className="grid gap-2 text-sm font-medium">
        CSV or JSON file
        <Input type="file" accept=".csv,.json,text/csv,application/json" disabled={reading || save.isPending}
          onChange={(event) => void selectFile(event.currentTarget.files?.[0])} />
      </label>
      <p className="text-sm text-muted-foreground">Use a CSV with headers or a JSON array of objects. Up to 500 items and 1 MiB per upload.</p>
      {reading && <p role="status" className="text-sm text-muted-foreground">Reading file…</p>}
      {fileError && <p role="alert" className="text-sm text-destructive">{fileError}</p>}
      {file && (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            {columns.map(([key, label]) => (
              <div key={key} className="grid min-w-0 gap-2 text-sm font-medium">
                <label htmlFor={`${mappingId}-${key}`}>{label}</label>
                <select id={`${mappingId}-${key}`} className="h-9 min-w-0 rounded-md border border-input bg-background px-3 text-sm"
                  disabled={save.isPending} required={key === 'input'} value={mapping[key]}
                  onChange={(event) => { setMapping({ ...mapping, [key]: event.target.value }); save.reset(); }}>
                  <option value="">{key === 'input' ? 'Choose a field' : 'Skip this field'}</option>
                  {file.columns.map((column) => <option key={column} value={column}>{column}</option>)}
                </select>
              </div>
            ))}
          </div>
          {prepared?.error && <p role="alert" className="text-sm text-destructive">{prepared.error}</p>}
          {prepared?.items && (
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full table-fixed text-left text-sm">
                <caption className="p-2 text-left text-muted-foreground">
                  Preview of {Math.min(5, prepared.items.length)} of {prepared.items.length} items
                </caption>
                <thead className="border-y bg-muted/60"><tr>
                  <th scope="col" className="p-2 font-medium">Input</th>
                  <th scope="col" className="p-2 font-medium">Expected output</th>
                  <th scope="col" className="p-2 font-medium">Tags</th>
                </tr></thead>
                <tbody className="divide-y">
                  {prepared.items.slice(0, 5).map((item, index) => (
                    <tr key={index} className="align-top">
                      <td className="p-2"><p className="truncate font-mono text-xs">{JSON.stringify(item.input)}</p></td>
                      <td className="p-2"><p className="truncate font-mono text-xs">{JSON.stringify(item.expectedOutput) ?? '—'}</p></td>
                      <td className="p-2"><p className="truncate text-xs">{item.tags?.join(', ') || '—'}</p></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {save.isError && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>Cancel</Button>
        <Button type="submit" disabled={!prepared?.body || save.isPending}>
          {save.isPending ? 'Importing…' : prepared?.items ? `Import ${prepared.items.length} ${prepared.items.length === 1 ? 'item' : 'items'}` : 'Import items'}
        </Button>
      </div>
    </form>
  );
}
