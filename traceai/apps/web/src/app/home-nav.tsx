/* Adapted from Launch UI's free navbar, navigation and sheet. See launch-ui-LICENSE.txt. */
'use client';

import Link from 'next/link';
import { Menu, Workflow, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { ThemeToggle } from '@/components/theme-toggle';
import { Button } from '@/components/ui/button';

const items = [
  ['Features', '#features'],
  ['How it works', '#how'],
  ['Workflows', '/workflows'],
  ['Get started', '/signup'],
  ['Log in', '/login'],
] as const;

export function Navbar() {
  return (
    <header className="relative z-20">
      <nav aria-label="Main" className="mx-auto flex h-18 max-w-7xl items-center gap-2 px-4 md:gap-6">
        <Link href="/" className="mr-auto flex items-center gap-2 text-lg font-semibold tracking-tight">
          <Workflow aria-hidden="true" className="size-7 -rotate-12" /> TraceAI
        </Link>
        {items.map(([label, href]) => (
          <Link key={href} href={href} className={href === '/signup' ? 'hidden' : 'hidden text-sm font-medium hover:underline md:block'}>{label}</Link>
        ))}
        <ThemeToggle />
        <Button asChild variant="outline" className="hidden rounded-md bg-foreground text-background hover:bg-foreground/85 hover:text-background sm:inline-flex"><Link href="/signup">Get started</Link></Button>
        <Dialog.Root>
          <Dialog.Trigger asChild>
            <Button variant="ghost" size="icon" aria-label="Open menu" className="md:hidden"><Menu /></Button>
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-30 bg-black/50" />
            <Dialog.Content aria-describedby={undefined} className="fixed inset-y-0 right-0 z-40 w-72 max-w-full bg-card p-6">
              <div className="flex items-center justify-between">
                <Dialog.Title className="font-bold">TraceAI</Dialog.Title>
                <Dialog.Close asChild><Button variant="ghost" size="icon" aria-label="Close menu"><X /></Button></Dialog.Close>
              </div>
              {items.map(([label, href]) => (
                <Dialog.Close key={href} asChild>
                  <Link href={href} className="block border-b py-4">{label}</Link>
                </Dialog.Close>
              ))}
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      </nav>
    </header>
  );
}
