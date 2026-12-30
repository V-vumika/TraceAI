'use client';

import { Contrast } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/button';

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
}

function readDarkMode() {
  return document.documentElement.classList.contains('dark');
}

// Server rendering and the first hydration pass share the same snapshot.
export function useDarkMode() {
  return useSyncExternalStore(subscribe, readDarkMode, () => false);
}

function toggleTheme() {
  const dark = document.documentElement.classList.toggle('dark');
  try {
    localStorage.setItem('traceai-theme', dark ? 'dark' : 'light');
  } catch {
    // The current tab still works when storage is blocked.
  }
}

export function ThemeToggle() {
  const dark = useDarkMode();

  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className="size-10 rounded-full"
      aria-label="Dark mode"
      aria-pressed={dark}
      title={dark ? 'Switch to light mode' : 'Switch to dark mode'}
      onClick={toggleTheme}
    >
      <Contrast aria-hidden="true" className="size-5 dark:rotate-180" />
    </Button>
  );
}
