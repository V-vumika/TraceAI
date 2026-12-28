import { WorkflowEditor } from '@/components/workflow-editor';

export default async function WorkflowPage({
  params,
  searchParams,
}: {
  params: Promise<{ workflowId: string }>;
  searchParams: Promise<{ template?: string }>;
}) {
  const [{ workflowId }, { template }] = await Promise.all([params, searchParams]);

  return <WorkflowEditor key={workflowId} workflowId={workflowId} templateSlug={template} />;
}