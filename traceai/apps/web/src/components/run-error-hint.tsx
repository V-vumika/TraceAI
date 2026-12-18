import { runErrorHint } from '@/lib/run-error-hints';

export function RunErrorHint({ error }: { error: unknown }) {
  const hint = runErrorHint(error);
  if (!hint) return null;

  return (
    <div className="space-y-1 rounded-md border bg-muted p-3 text-sm">
      <p className="font-medium">{hint.title}</p>
      <p className="text-muted-foreground">{hint.action}</p>
    </div>
  );
}
