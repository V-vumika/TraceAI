import { apiFetch } from './api';

export type Dataset = { id: string; name: string; description: string | null; workspaceId: string };
export type DatasetItemValues = { input: unknown; expectedOutput?: unknown; tags?: string[] };
export type DatasetItem = {
  id: string;
  input: unknown;
  expectedOutput: unknown;
  actualOutput: unknown;
  hasExpectedOutput: boolean;
  hasActualOutput: boolean;
  tags: string[];
  sourceRunId: string | null;
  sourceStepId: string | null;
};
export type DatasetSource = { runIds: string[] } | { stepIds: string[] };

const datasetsPath = (workspaceId: string) => `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/datasets`;
const datasetPath = (datasetId: string) => `/api/v1/datasets/${encodeURIComponent(datasetId)}`;
const itemsPath = (datasetId: string) => `${datasetPath(datasetId)}/items`;

export function fetchDatasets(workspaceId: string, offset: number, signal: AbortSignal) {
  return apiFetch<{ datasets: Dataset[]; nextOffset: number | null }>(
    `${datasetsPath(workspaceId)}?offset=${offset}`,
    { signal, cache: 'no-store' },
  );
}

export async function createDataset(workspaceId: string, name: string) {
  const { dataset } = await apiFetch<{ dataset: Dataset }>(datasetsPath(workspaceId), {
    method: 'POST', body: JSON.stringify({ name }),
  });
  return dataset;
}

export function addDatasetSource(datasetId: string, source: DatasetSource, markExpected: boolean) {
  return apiFetch(`${itemsPath(datasetId)}/from-runs`, {
    method: 'POST', body: JSON.stringify({ ...source, markExpected }),
  });
}

export function fetchDataset(datasetId: string, signal: AbortSignal) {
  return apiFetch<{ dataset: Dataset }>(datasetPath(datasetId), { signal, cache: 'no-store' });
}

export function fetchDatasetItems(datasetId: string, offset: number, signal: AbortSignal) {
  return apiFetch<{ items: DatasetItem[]; nextOffset: number | null }>(
    `${itemsPath(datasetId)}?offset=${offset}`, { signal, cache: 'no-store' },
  );
}

export function createDatasetItem(datasetId: string, values: DatasetItemValues) {
  return apiFetch<{ item: DatasetItem }>(itemsPath(datasetId), { method: 'POST', body: JSON.stringify(values) });
}

export function updateDatasetItem(datasetId: string, itemId: string, values: DatasetItemValues & { clearExpectedOutput?: true }) {
  return apiFetch<{ item: DatasetItem }>(`${itemsPath(datasetId)}/${encodeURIComponent(itemId)}`, {
    method: 'PATCH', body: JSON.stringify(values),
  });
}

export function importDatasetItems(datasetId: string, body: string) {
  return apiFetch<{ imported: number }>(`${itemsPath(datasetId)}/import`, { method: 'POST', body });
}
