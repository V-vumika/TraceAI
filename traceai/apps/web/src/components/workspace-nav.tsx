import Link from 'next/link';
import { ThemeToggle } from '@/components/theme-toggle';
import { Menu, Workflow } from 'lucide-react';

const links = [
  { href: '/workflows', label: 'Workflows' },
  { href: '/runs', label: 'Runs' },
  { href: '/dashboard', label: 'Dashboard' },
  { href: '/datasets', label: 'Datasets' },
];

export function WorkspaceNav({ active }: { active: string }) {
  const destinations = links.map(({ href, label }) => (
    <Link key={href} href={href} aria-current={active === label ? 'page' : undefined}
      className="block rounded-full px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted aria-[current=page]:bg-secondary aria-[current=page]:text-foreground">
      {label}
    </Link>
  ));

  return (
    <nav aria-label="Workspace navigation" className="relative z-10 flex items-center justify-between rounded-full border bg-card px-3 py-2 shadow-sm sm:pl-5">
      <Link href="/workflows" className="flex items-center gap-2 text-xl font-bold tracking-tight">
        <Workflow aria-hidden="true" className="size-7 -rotate-12" strokeWidth={2.4} />
        TraceAI
      </Link>
      <div className="hidden items-center gap-1 md:flex">{destinations}</div>
      <div className="flex items-center gap-1">
        <ThemeToggle />
        <details className="relative">
          <summary className="flex size-10 cursor-pointer list-none items-center justify-center rounded-full bg-muted hover:bg-secondary [&::-webkit-details-marker]:hidden">
            <Menu className="size-5" aria-hidden="true" /><span className="sr-only">Menu</span>
          </summary>
          <div className="absolute right-0 top-12 w-48 rounded-2xl border bg-popover p-2 shadow-lg">
            {destinations}
          </div>
        </details>
      </div>
    </nav>
  );
}
