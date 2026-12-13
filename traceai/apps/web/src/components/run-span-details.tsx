'use client';

import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef } from 'react';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { fetchRunSpan, type RunTraceSpan } from '@/lib/runs-api';

const tokens = new Intl.NumberFormat();
const currency = new Intl.NumberFormat(undefined, {
  style: 'currency', currency: 'USD', maximumFractionDigits: 6,
});
const textMessage = z.tuple([
  z.object({ role: z.enum(['user', 'assistant']), parts: z.tuple([z.object({ type: z.literal('text'), content: z.string() })]) }),
]);

function displayContent(value: string) {
  try {
    const json: unknown = JSON.parse(value);
    const text = textMessage.safeParse(json);
    return text.success ? text.data[0].parts[0].content : JSON.stringify(json, null, 2);
  } catch {
    return value;
  }
}

function Payload({ label, text }: { label: string; text: string | null }) {
  return (
    <section className="min-w-0 space-y-2">
      <h4 className="text-sm font-medium">{label}</h4>
      {text === null
        ? <p className="text-sm text-muted-foreground">Not recorded</p>
        : <pre className="max-h-60 overflow-auto rounded-md border bg-background p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
            {displayContent(text)}
          </pre>}
    </section>
  );
}

export function RunSpanDetails({ runId, span, focusDetails, linkedNode, close }: {
  runId: string;
  span: RunTraceSpan;
  focusDetails: boolean;
  linkedNode?: { label: string; view: () => void } | undefined;
  close: () => void;
}) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const detail = useQuery({
    queryKey: ['run-span', runId, span.spanId],
    queryFn: ({ signal }) => fetchRunSpan(runId, span.spanId, signal),
    retry: false,
  });
  useEffect(() => {
    if (focusDetails) heading.current?.focus();
  }, [focusDetails]);
  const item = detail.data?.span;
  const llm = span.kind === 'llm';

  return (
    <section aria-labelledby={id} className="space-y-4 border-t bg-muted/25 p-4">
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id={id} ref={heading} tabIndex={-1} className="font-medium">Span details</h3>
          <p className="mt-1 break-words text-sm text-muted-foreground">{span.name} · <code>{span.spanId}</code></p>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {linkedNode && (
            <Button type="button" size="sm" variant="outline" aria-label={`View ${linkedNode.label} on canvas`}
              onClick={linkedNode.view}>
              View node
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" onClick={close}>Close span details</Button>
        </div>
      </header>
      {detail.isPending ? (
        <p role="status" className="text-sm text-muted-foreground">Loading span details…</p>
      ) : detail.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          Could not load span details.
          <Button type="button" size="sm" variant="outline" disabled={detail.isFetching}
            onClick={() => void detail.refetch()}>Try again</Button>
        </div>
      ) : item && (
        <>
          {llm && (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 lg:grid-cols-5">
              {[
                ['Provider', item.provider],
                ['Model', item.model],
                ['Input tokens', item.inputTokens === null ? null : tokens.format(BigInt(item.inputTokens))],
                ['Output tokens', item.outputTokens === null ? null : tokens.format(BigInt(item.outputTokens))],
                ['Estimated cost', item.costUsd === null ? null
                  : item.costUsd > 0 && item.costUsd < 0.000001 ? '<$0.000001' : currency.format(item.costUsd)],
              ].map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="mt-1 text-sm font-medium break-words tabular-nums">{value ?? 'Not recorded'}</dd>
                </div>
              ))}
            </dl>
          )}
          {item.status === 'error' && (
            <div className="rounded-md border border-destructive/25 bg-destructive/5 p-3 text-sm">
              <h4 className="font-medium text-destructive">Error</h4>
              {item.errorType && <p className="mt-1 font-mono text-xs break-words">{item.errorType}</p>}
              <p className="mt-1 whitespace-pre-wrap break-words">{item.errorMessage ?? 'No error message recorded.'}</p>
            </div>
          )}
          {item.contentUnavailable ? (
            <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
              Stored span content is temporarily unavailable.
              <Button type="button" size="sm" variant="outline" disabled={detail.isFetching}
                onClick={() => void detail.refetch()}>Retry content</Button>
            </div>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2">
              <Payload label={llm ? 'Prompt' : 'Input'} text={item.input} />
              <Payload label={llm ? 'Response' : 'Output'} text={item.output} />
            </div>
          )}
        </>
      )}
    </section>
  );
}
