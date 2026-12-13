'use client';

import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { fetchRunStep, type RunStep } from '@/lib/run-stream';

function Detail({ title, text }: { title: string; text: string }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">{title}</h3>
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs">
        {text}
      </pre>
    </section>
  );
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

function StepData({ runId, selected }: { runId: string; selected: RunStep }) {
  const { data, isPending, isError } = useQuery({
    queryKey: ['run-step', runId, selected.id, selected.attempt, selected.status],
    queryFn: ({ signal }) => fetchRunStep(runId, selected.id, signal),
    retry: (count, error) => count < 1 && !(error instanceof ApiError && error.status < 500),
    // The worker saves input after the running event. Check until the input or outcome arrives.
    refetchInterval: ({ state }) =>
      state.data?.status === 'running' && state.data.input === null ? 2_000 : false,
  });

  if (isPending)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading step details…
      </p>
    );
  if (isError)
    return (
      <p role="alert" className="text-sm">
        Step details are unavailable.
      </p>
    );

  return (
    <>
      <p className="text-sm text-muted-foreground">
        Iteration {data.iteration} · {data.status === 'retrying' ? 'Next attempt' : 'Attempt'}{' '}
        {data.attempt}
      </p>
      <Detail title="Input" text={json(data.input)} />
      <Detail title="Output" text={json(data.output)} />
      <Detail
        title={data.status === 'retrying' ? 'Previous attempt logs' : 'Logs'}
        text={data.logs?.length ? data.logs.join('\n') : 'No logs recorded.'}
      />
      <Detail title="Error" text={data.error === null ? 'No error recorded.' : json(data.error)} />
    </>
  );
}

export function RunNodeInspector({
  runId,
  label,
  step,
  viewSpan,
  onClose,
}: {
  runId: string;
  label: string;
  step: RunStep | undefined;
  viewSpan?: ((trigger: HTMLButtonElement) => void) | undefined;
  onClose: () => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);

  return (
    <aside aria-label="Node inspector" className="min-w-0 space-y-4 rounded-lg border p-4">
      <div className="flex items-start justify-between gap-2">
        <h2 ref={title} tabIndex={-1} className="break-all font-semibold">
          {label}
        </h2>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
      {viewSpan && (
        <Button type="button" variant="outline" size="sm" onClick={(event) => viewSpan(event.currentTarget)}>
          View span
        </Button>
      )}
      {step ? (
        <StepData runId={runId} selected={step} />
      ) : (
        <p className="text-sm text-muted-foreground">No step record yet.</p>
      )}
    </aside>
  );
}
