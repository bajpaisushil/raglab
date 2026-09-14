'use client';

import * as React from 'react';
import { ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';

type Json = unknown;

function typeOf(v: Json): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function Primitive({ value }: { value: Json }) {
  const t = typeOf(value);
  const cls =
    t === 'string'
      ? 'text-ok'
      : t === 'number'
        ? 'text-primary'
        : t === 'boolean'
          ? 'text-accent'
          : 'text-muted-foreground';
  return <span className={cls}>{t === 'string' ? `"${String(value)}"` : String(value)}</span>;
}

function Node({
  name,
  value,
  depth,
  defaultOpen,
}: {
  name?: string;
  value: Json;
  depth: number;
  defaultOpen: number;
}) {
  const t = typeOf(value);
  const isBranch = t === 'object' || t === 'array';
  const [open, setOpen] = React.useState(depth < defaultOpen);

  if (!isBranch) {
    return (
      <div className="flex gap-1.5 py-px" style={{ paddingLeft: depth * 12 }}>
        {name !== undefined && <span className="text-muted-foreground">{name}:</span>}
        <Primitive value={value} />
      </div>
    );
  }

  const entries = t === 'array' ? (value as Json[]).map((v, i) => [String(i), v] as const) : Object.entries(value as Record<string, Json>);

  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-1 py-px text-left hover:bg-surface-2"
        style={{ paddingLeft: depth * 12 }}
      >
        <ChevronRight className={cn('h-3 w-3 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        {name !== undefined && <span className="text-muted-foreground">{name}:</span>}
        <span className="text-muted-foreground/70">
          {t === 'array' ? `[${entries.length}]` : `{${entries.length}}`}
        </span>
      </button>
      {open &&
        entries.map(([k, v]) => <Node key={k} name={k} value={v} depth={depth + 1} defaultOpen={defaultOpen} />)}
    </div>
  );
}

/** Expandable JSON inspector for metadata, configs and raw run objects. */
export function JsonView({
  data,
  className,
  defaultOpenDepth = 1,
  maxHeight = '20rem',
}: {
  data: Json;
  className?: string;
  defaultOpenDepth?: number;
  maxHeight?: string;
}) {
  return (
    <div
      className={cn(
        'scrollbar-thin overflow-auto rounded-md border border-border bg-surface-2 p-2 font-mono text-[11px] leading-relaxed',
        className,
      )}
      style={{ maxHeight }}
    >
      <Node value={data} depth={0} defaultOpen={defaultOpenDepth} />
    </div>
  );
}
