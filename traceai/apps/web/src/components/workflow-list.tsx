import Link from 'next/link';
import { useState } from 'react';
import { ChevronRight, Clock3, History, LayoutTemplate, Search, Workflow } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import type { WorkflowSummary } from '@/lib/workflows-api';

const week = 7 * 24 * 60 * 60 * 1000;
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function WorkflowStats({ workflows, asOf }: { workflows: WorkflowSummary[]; asOf: number }) {
  const updates = workflows.map((workflow) => Date.parse(workflow.updatedAt));
  const recent = updates.filter((date) => date >= asOf - week && date <= asOf).length;
  const latest = updates.reduce((max, date) => Math.max(max, date), -Infinity);
  const stats = [
    { label: 'Total workflows', value: workflows.length, icon: Workflow },
    { label: 'Updated in the last 7 days', value: recent, icon: History },
    { label: 'Last change', value: workflows.length ? dates.format(latest) : 'No changes yet', icon: Clock3 },
  ];

  return (
    <dl className="grid divide-y rounded-lg border bg-card sm:grid-cols-3 sm:divide-x sm:divide-y-0">
      {stats.map(({ label, value, icon: Icon }) => (
        <div key={label} className="flex items-center justify-between gap-2 px-4 py-3 sm:block sm:py-4">
          <dt className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Icon className="hidden size-4 sm:block" aria-hidden="true" /> {label}
          </dt>
          <dd className="text-right font-mono text-[13px] font-semibold tabular-nums sm:mt-2 sm:text-left sm:text-sm sm:leading-6">
            {typeof value === 'number' ? <span className="sm:text-lg">{value}</span> : value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

const sortOptions = {
  recent: 'Latest update',
  oldest: 'Oldest update',
  ascending: 'Name (A to Z)',
  descending: 'Name (Z to A)',
};

export function WorkflowList({ workflows, onTemplates }: {
  workflows: WorkflowSummary[];
  onTemplates: () => void;
}) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState('recent');
  const term = query.trim().toLowerCase();
  const visible = workflows
    .filter((item) => item.name.toLowerCase().includes(term))
    .sort((a, b) => {
      if (sort === 'ascending') return names.compare(a.name, b.name);
      if (sort === 'descending') return names.compare(b.name, a.name);
      const delta = Date.parse(a.updatedAt) - Date.parse(b.updatedAt);
      return sort === 'oldest' ? delta : -delta;
    });

  if (!workflows.length) {
    return (
      <Card className="items-center gap-3 rounded-lg border border-dashed py-12 text-center shadow-none ring-0">
        <Workflow aria-hidden="true" className="size-8 text-muted-foreground" />
        <h2 className="font-semibold">No workflows yet</h2>
        <p className="px-4 text-muted-foreground">Create a workflow from scratch or start with a working example.</p>
        <Button variant="outline" className="rounded-md" onClick={onTemplates}>
          <LayoutTemplate aria-hidden="true" /> Browse templates
        </Button>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-0 flex-1 basis-56 sm:max-w-xs">
          <Search aria-hidden="true" className="pointer-events-none absolute top-2.5 left-3 size-4 text-muted-foreground" />
          <Input type="search" aria-label="Search workflows by name" placeholder="Search workflows by name"
            className="h-9 rounded-md bg-card pl-9 text-sm" value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
        <span role="status" className="text-[13px] text-muted-foreground sm:mr-4 sm:ml-auto">
          {visible.length} of {workflows.length}
        </span>
        <label className="flex items-center gap-2 text-[13px] text-muted-foreground">
          Sort by
          <select className="h-9 rounded-md border border-input bg-card px-2 text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            value={sort} onChange={(event) => setSort(event.target.value)}>
            {Object.entries(sortOptions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </div>
      {visible.length === 0 ? (
        <div className="rounded-lg border bg-card p-8 text-center">
          <p className="mb-3 font-medium">No workflows match your search.</p>
          <Button variant="outline" onClick={() => setQuery('')}>Clear search</Button>
        </div>
      ) : (
        <ul className="divide-y rounded-lg border bg-card">
          {visible.map((item) => (
            <li key={item.id}>
              <Link href={`/workflows/${item.id}`} prefetch={false}
                className="flex items-center gap-4 rounded-md px-4 py-3 hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                <Workflow className="hidden size-8 shrink-0 rounded-md border bg-background p-1.5 sm:block" aria-hidden="true" />
                <div className="min-w-0 flex-1 sm:flex sm:items-center sm:justify-between sm:gap-4">
                  <div className="min-w-0">
                    <h2 className="line-clamp-2 text-sm font-semibold break-words">{item.name}</h2>
                    <p className="mt-1 line-clamp-2 text-[13px] break-words text-muted-foreground sm:line-clamp-1">{item.description?.trim() || 'No description'}</p>
                  </div>
                  <p className="mt-2 shrink-0 text-xs text-muted-foreground sm:mt-0 sm:text-right">
                    Updated <time dateTime={item.updatedAt}>{dates.format(new Date(item.updatedAt))}</time>
                  </p>
                </div>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
