'use client';

import { useMutation } from '@tanstack/react-query';
import Link from 'next/link';
import { Switch } from 'radix-ui';
import { useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { ApiError } from '@/lib/api';
import { replayFromStep, replayStep, type StepReplayRequest } from '@/lib/runs-api';

const textareaClass = 'w-full rounded-md border border-input bg-background p-2 text-sm focus-visible:outline-2 focus-visible:outline-ring';

export function RunStepReplay({ runId, nodeId, stepId, llm, recordedPrompt }: {
  runId: string;
  nodeId: string;
  stepId: string;
  llm: boolean;
  recordedPrompt?: string | undefined;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [config, setConfig] = useState('');
  const [safeMode, setSafeMode] = useState(true);
  const [invalidConfig, setInvalidConfig] = useState(false);
  const replay = useMutation({
    mutationFn: ({ fromHere, ...request }: StepReplayRequest & { fromHere: boolean }) =>
      fromHere ? replayFromStep(runId, nodeId, stepId, request) : replayStep(stepId, request),
    retry: false,
  });

  function close() {
    setOpen(false);
    setPrompt('');
    setConfig('');
    setSafeMode(true);
    setInvalidConfig(false);
    replay.reset();
    trigger.current?.focus();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    startReplay(false);
  }

  function startReplay(fromHere: boolean) {
    if (replay.isPending || replay.isSuccess) return;

    let configOverrides: Record<string, unknown>;
    try {
      const value: unknown = config.trim() ? JSON.parse(config) : {};
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        setInvalidConfig(true);
        return;
      }
      configOverrides = value as Record<string, unknown>;
    } catch {
      setInvalidConfig(true);
      return;
    }

    if (llm && prompt.trim()) configOverrides = { ...configOverrides, prompt };
    replay.mutate({ configOverrides, safeMode, fromHere });
  }

  return (
    <div className="space-y-3">
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        size="sm"
        aria-expanded={open}
        aria-controls={id}
        disabled={replay.isPending}
        onClick={() => { if (open) close(); else setOpen(true); }}
      >
        Replay step
      </Button>
      {open && (
        <section id={id} aria-label="Step replay" className="space-y-3 rounded-lg border bg-muted/25 p-3">
          {replay.data ? (
            <>
              <p role="status" className="text-sm font-medium">Replay queued</p>
              <Button asChild size="sm">
                <Link href={`/runs/${encodeURIComponent(replay.data.runId)}`}>Open replay run</Link>
              </Button>
            </>
          ) : (
            <form onSubmit={submit}>
              <fieldset disabled={replay.isPending} className="min-w-0 space-y-3">
                {llm && (
                  <div className="space-y-2">
                    <Label htmlFor={`${id}-prompt`}>Prompt override</Label>
                    <textarea
                      id={`${id}-prompt`}
                      className={textareaClass}
                      rows={4}
                      placeholder="Leave blank to keep the saved prompt"
                      value={prompt}
                      onChange={(event) => setPrompt(event.target.value)}
                    />
                    {recordedPrompt && (
                      <Button type="button" variant="ghost" size="sm" onClick={() => setPrompt(recordedPrompt)}>
                        Use recorded prompt
                      </Button>
                    )}
                  </div>
                )}
                <div className="space-y-2">
                  <Label htmlFor={`${id}-config`}>Configuration overrides (JSON)</Label>
                  <textarea
                    id={`${id}-config`}
                    className={`${textareaClass} font-mono`}
                    rows={4}
                    spellCheck={false}
                    placeholder="{}"
                    aria-invalid={invalidConfig}
                    aria-describedby={invalidConfig ? `${id}-config-error` : undefined}
                    value={config}
                    onChange={(event) => {
                      setConfig(event.target.value);
                      setInvalidConfig(false);
                    }}
                  />
                  {invalidConfig && (
                    <p id={`${id}-config-error`} role="alert" className="text-sm text-destructive">
                      Enter a JSON object with the fields you want to change.
                    </p>
                  )}
                </div>
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Switch.Root
                      id={`${id}-safe`}
                      checked={safeMode}
                      onCheckedChange={setSafeMode}
                      aria-describedby={`${id}-safe-help`}
                      className="inline-flex h-5 w-9 items-center rounded-full bg-input p-0.5 focus-visible:outline-2 focus-visible:outline-ring data-[state=checked]:bg-primary"
                    >
                      <Switch.Thumb className="size-4 rounded-full bg-background transition-transform data-[state=checked]:translate-x-4" />
                    </Switch.Root>
                    <Label htmlFor={`${id}-safe`}>Safe mode</Label>
                  </div>
                  <p id={`${id}-safe-help`} className="text-xs text-muted-foreground">
                    {safeMode ? 'HTTP and model calls use mock responses.' : 'This replay can call external services.'}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" size="sm">Start replay</Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => startReplay(true)}>
                    Replay from here
                  </Button>
                </div>
                <p role="status" className="text-xs text-muted-foreground">
                  {replay.isPending ? 'Starting replay…' : 'Replay from here also runs downstream steps.'}
                </p>
              </fieldset>
              {replay.isError && (
                <p role="alert" className="mt-2 text-sm text-destructive">
                  {replay.error instanceof ApiError ? replay.error.message : 'Could not start the replay.'}
                </p>
              )}
            </form>
          )}
        </section>
      )}
    </div>
  );
}
