import { DatasetDetails } from '@/components/dataset-details';

export default async function DatasetPage({ params }: { params: Promise<{ datasetId: string }> }) {
  const { datasetId } = await params;
  return <DatasetDetails key={datasetId} datasetId={datasetId} />;
}
