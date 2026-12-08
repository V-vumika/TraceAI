import { notFound } from 'next/navigation';
import { z } from 'zod';
import { RunStatus } from '@/components/run-status';

export default async function RunPage({ params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  if (!z.uuid().safeParse(runId).success) notFound();
  const id = runId.toLowerCase();
  return <RunStatus key={id} runId={id} />;
}
