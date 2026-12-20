import { EvalReport } from '@/components/eval-report';

export default async function EvalReportPage({ params }: { params: Promise<{ evalRunId: string }> }) {
  const { evalRunId } = await params;
  return <EvalReport key={evalRunId} evalRunId={evalRunId} />;
}
