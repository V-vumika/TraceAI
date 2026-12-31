import Link from 'next/link';
import { ThemeToggle } from '@/components/theme-toggle';
import { useRef } from 'react';
import { Activity, ChartColumn, Database, Menu, Workflow, X } from 'lucide-react';
import { Button } from '@/components/ui/button';

const links = [
  { href: '/workflows', label: 'Workflows', icon: Workflow },
  { href: '/runs', label: 'Runs', icon: Activity },
  { href: '/dashboard', label: 'Dashboard', icon: ChartColumn },
  { href: '/datasets', label: 'Database', icon: Database },
  { href: '/workflows/demo', label: 'Workflow demo', icon: Workflow },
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

export function WorkflowSidebar() {
  const drawer = useRef<HTMLDialogElement>(null);
  const destinations = (
    <nav aria-label="Workspace navigation" className="grid gap-1 px-3">
      {links.map(({ href, label, icon: Icon }) => (
        <Link
          key={href}
          href={href}
          aria-current={href === '/workflows' ? 'page' : undefined}
          onClick={() => drawer.current?.close()}
          className="flex items-center gap-3 rounded-md px-3 py-2 text-sm text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:bg-coral/35 aria-[current=page]:font-semibold aria-[current=page]:text-foreground"
        >
          <Icon aria-hidden="true" className="size-4" /> {label}
        </Link>
      ))}
    </nav>
  );

  return (
    <>
      <aside className="fixed inset-y-0 left-0 hidden w-52 overflow-y-auto border-r bg-sidebar md:block">
        <div className="flex h-16 items-center gap-2 px-6 text-lg font-bold tracking-tight">
          <Workflow aria-hidden="true" className="size-6 -rotate-12" /> TraceAI
        </div>
        {destinations}
      </aside>
      <Button type="button" variant="outline" className="mr-auto rounded-md sm:mr-0 md:hidden" aria-haspopup="dialog"
        onClick={() => drawer.current?.showModal()}>
        <Menu aria-hidden="true" /> Menu
      </Button>
      <dialog ref={drawer} aria-label="TraceAI navigation"
        className="m-0 h-dvh max-h-dvh w-64 border-r bg-sidebar text-foreground backdrop:bg-black/40">
        <div className="flex h-16 items-center justify-between px-4 text-lg font-bold">
          TraceAI
          <Button type="button" variant="ghost" size="icon" aria-label="Close menu" onClick={() => drawer.current?.close()}>
            <X aria-hidden="true" />
          </Button>
        </div>
        {destinations}
      </dialog>
    </>
  );
}
