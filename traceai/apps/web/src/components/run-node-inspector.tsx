'use client';

import { skipToken, useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { RunAddToDataset } from '@/components/run-add-to-dataset';
import { RunErrorHint } from '@/components/run-error-hint';
import { RunStepReplay } from '@/components/run-step-replay';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { fetchRunStep, type RunStep } from '@/lib/run-stream';
import { fetchRunSpan } from '@/lib/runs-api';
import { formatSpanContent } from '@/lib/trace-links';

function Detail({ title, text }: { title: string; text: string }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">{title}</h3>
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-muted p-3 text-xs">
        {text}
      </pre>
    </section>
  );
}

const json = (value: unknown) => JSON.stringify(value, null, 2) ?? 'Not recorded.';

type PromptProps = {
  nodeType?: string | undefined;
  promptSpanId?: string | undefined;
  traceFetching: boolean;
  refreshTrace: () => void;
};

function PromptStatus({ text, retry }: { text: string; retry?: (() => void) | undefined }) {
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">Prompt</h3>
      <p role="status" className="text-sm text-muted-foreground">{text}</p>
      {retry && <Button type="button" variant="outline" size="sm" onClick={retry}>Retry prompt</Button>}
    </section>
  );
}

function useRecordedPrompt(runId: string, spanId?: string) {
  return useQuery({
    queryKey: ['run-span', runId, spanId],
    queryFn: spanId ? ({ signal }) => fetchRunSpan(runId, spanId, signal) : skipToken,
    retry: false,
  });
}

function RecordedPrompt({ query }: { query: ReturnType<typeof useRecordedPrompt> }) {
  const span = query.data?.span;
  if (query.isPending) return <PromptStatus text="Loading recorded prompt…" />;
  if (query.isError || span?.contentUnavailable) {
    return <PromptStatus text="Recorded prompt is temporarily unavailable."
      retry={query.isFetching ? undefined : () => { void query.refetch(); }} />;
  }
  return <Detail title="Prompt" text={span?.input == null ? 'No prompt recorded for this attempt.' : formatSpanContent(span.input)} />;
}

function StepData({ runId, workspaceId, selected, nodeType, promptSpanId, traceFetching, refreshTrace }: {
  runId: string; workspaceId?: string | undefined; selected: RunStep;
} & PromptProps) {
  const { data, isPending, isError } = useQuery({
    queryKey: ['run-step', runId, selected.id, selected.attempt, selected.status],
    queryFn: ({ signal }) => fetchRunStep(runId, selected.id, signal),
    retry: (count, error) => count < 1 && !(error instanceof ApiError && error.status < 500),
    // The worker saves input after the running event. Check until the input or outcome arrives.
    refetchInterval: ({ state }) =>
      state.data?.status === 'running' && state.data.input === null ? 2_000 : false,
  });
  const prompt = useRecordedPrompt(runId, promptSpanId);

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

  const configuration = data.configuration;
  const llm = configuration?.nodeType === 'llm' || nodeType === 'llm';
  const span = prompt.data?.span;
  const recordedPrompt = span?.input != null && !span.contentUnavailable ? formatSpanContent(span.input) : undefined;
  const canReplay = configuration && (data.status === 'succeeded' || data.status === 'failed');
  return (
    <>
      <p className="text-sm text-muted-foreground">
        Iteration {data.iteration} · {data.status === 'retrying' ? 'Next attempt' : 'Attempt'}{' '}
        {data.attempt}
      </p>
      <RunErrorHint error={data.error} />
      {data.status === 'failed' && <Detail title="Error" text={data.error == null ? 'No error recorded.' : json(data.error)} />}
      {canReplay && (
        <RunStepReplay key={data.id} runId={runId} nodeId={data.nodeId} stepId={data.id}
          llm={llm} recordedPrompt={recordedPrompt} />
      )}
      {workspaceId && data.status === 'failed' && (data.inputCaptured !== false || data.input !== null) && (
        <div className="flex flex-wrap items-center gap-2">
          <RunAddToDataset key={data.id} workspaceId={workspaceId} source={{ stepIds: [data.id] }}
            canMarkExpected={data.hasRecordedOutput ?? (data.output != null)} />
        </div>
      )}
      <Detail title="Input" text={json(data.input)} />
      <Detail title="Saved configuration" text={configuration ? json(configuration) : 'Saved configuration is unavailable.'} />
      {promptSpanId ? <RecordedPrompt query={prompt} /> : llm && (
        <PromptStatus
          text={traceFetching ? 'Checking the trace for a recorded prompt…' : 'No prompt recorded for this attempt.'}
          retry={traceFetching ? undefined : refreshTrace}
        />
      )}
      <Detail title="Output" text={json(data.output)} />
      <Detail
        title={data.status === 'retrying' ? 'Previous attempt logs' : 'Logs'}
        text={data.logs?.length ? data.logs.join('\n') : 'No logs recorded.'}
      />
      {data.status !== 'failed' && <Detail title="Error" text={data.error == null ? 'No error recorded.' : json(data.error)} />}
    </>
  );
}

export function RunNodeInspector({
  runId,
  workspaceId,
  label,
  step,
  viewSpan,
  onClose,
  ...promptProps
}: {
  runId: string;
  workspaceId?: string | undefined;
  label: string;
  step: RunStep | undefined;
  viewSpan?: ((trigger: HTMLButtonElement) => void) | undefined;
  onClose: () => void;
} & PromptProps) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);

  return (
    <aside aria-label="Node inspector" className="min-w-0 space-y-4 rounded-lg border p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {step?.status === 'failed' && <p className="text-sm font-medium text-destructive">Failed step</p>}
          <h2 ref={title} tabIndex={-1} className="break-words font-semibold">{label}</h2>
        </div>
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
        <StepData runId={runId} workspaceId={workspaceId} selected={step} {...promptProps} />
      ) : (
        <p className="text-sm text-muted-foreground">No step record yet.</p>
      )}
    </aside>
  );
}
