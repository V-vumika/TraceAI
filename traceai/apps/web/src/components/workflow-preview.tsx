import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import type { workflowTemplates } from '@traceai/nodes';
import { RunCanvas } from './run-canvas';
import { Button } from './ui/button';
import { createWorkflow } from '@/lib/workflows-api';
import styles from './workflow-studio.module.css';

export function WorkflowPreview({ template, workspaceId, saved }: {
  template: (typeof workflowTemplates)[number];
  workspaceId: string;
  saved: boolean;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const node = template.graph.nodes.find(item => item.id === selected);
  const router = useRouter();
  const client = useQueryClient();
  const create = useMutation({
    mutationFn: () => createWorkflow(workspaceId, template.name, template.slug),
    onSuccess: ({ workflow }) => {
      void client.invalidateQueries({ queryKey: ['workflows', workspaceId] });
      router.push(`/workflows/${workflow.id}?template=${encodeURIComponent(template.slug)}`);
    },
    retry: false,
  });
  return (
    <div className={`${styles.canvas} overflow-hidden rounded-2xl`}>
      <div className="flex flex-wrap items-center justify-between gap-3 p-6">
        <div>
          <span className="font-mono text-xs uppercase text-primary">Sample · Read only</span>
          <h2 className="mt-2 text-xl font-semibold">{template.name}</h2>
          <p className="text-sm text-muted-foreground">{template.description}</p>
        </div>
        <Button disabled={!saved || create.isPending || create.isSuccess} onClick={() => create.mutate()}>
          {saved ? 'Create separate draft' : 'Waiting for draft save'}
        </Button>
        {create.error && <p role="alert">{create.error.message}</p>}
      </div>
      <div className="overflow-x-auto">
        <div className="min-w-[44rem]">
          <RunCanvas graph={template.graph} steps={[]} inspectedNodeId={selected} linkedNodeId={null}
            focusRequest={null} onInspect={setSelected} />
        </div>
      </div>
      {node && <div className="border-t bg-card p-4">
        <h3 className="font-semibold">{node.data.label} · {node.data.nodeType}</h3>
        <pre className="max-h-48 overflow-auto text-xs">{JSON.stringify(node.data.config, null, 2)}</pre>
      </div>}
    </div>
  );
}
