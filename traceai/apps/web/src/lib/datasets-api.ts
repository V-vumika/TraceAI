import { apiFetch } from './api';

type Dataset = { id: string; name: string };
export type DatasetSource = { runIds: string[] } | { stepIds: string[] };

const datasetsPath = (workspaceId: string) => `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/datasets`;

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
  return apiFetch(`/api/v1/datasets/${encodeURIComponent(datasetId)}/items/from-runs`, {
    method: 'POST', body: JSON.stringify({ ...source, markExpected }),
  });
}
