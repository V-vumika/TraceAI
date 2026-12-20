import Link from 'next/link';
import { EvalComparison } from '@/components/eval-comparison';

export default async function EvalComparisonPage({ searchParams }: { searchParams: Promise<{
  a?: string | string[]; b?: string | string[];
}> }) {
  const { a, b } = await searchParams;
  if (typeof a === 'string' && typeof b === 'string' && a && b && a.toLowerCase() !== b.toLowerCase()) {
    return <EvalComparison key={`${a}/${b}`} a={a} b={b} />;
  }
  return (
    <main className="mx-auto w-full max-w-5xl space-y-3 px-4 py-7 sm:px-6">
      <h1 className="text-2xl font-semibold tracking-tight">Compare evaluations</h1>
      <p className="text-sm text-muted-foreground">Open a dataset and choose two evaluations to compare.</p>
      <Link className="text-sm underline underline-offset-4" href="/datasets">Back to datasets</Link>
    </main>
  );
}
