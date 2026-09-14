import * as React from 'react';
import { cn } from '@/lib/utils';

/** Compact labelled figure. Used in dense instrument-panel rows. */
export function Stat({
  label,
  value,
  sub,
  tone = 'default',
  className,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  sub?: React.ReactNode;
  tone?: 'default' | 'ok' | 'warn' | 'danger' | 'muted';
  className?: string;
}) {
  const toneCls = {
    default: 'text-foreground',
    ok: 'text-ok',
    warn: 'text-warn',
    danger: 'text-destructive',
    muted: 'text-muted-foreground',
  }[tone];
  return (
    <div className={cn('min-w-0', className)}>
      <div className="truncate text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className={cn('tabular truncate text-lg font-semibold leading-tight', toneCls)}>{value}</div>
      {sub && <div className="truncate text-[10px] text-muted-foreground">{sub}</div>}
    </div>
  );
}

export function StatRow({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn('grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4', className)}>{children}</div>;
}

/** Label/value line for dense key-value listings such as chunk metadata. */
export function KeyValue({
  k,
  v,
  mono = true,
  tone,
}: {
  k: React.ReactNode;
  v: React.ReactNode;
  mono?: boolean;
  tone?: 'default' | 'muted';
}) {
  return (
    <div className="flex items-baseline gap-2 py-0.5 text-[11px]">
      <span className="shrink-0 text-muted-foreground">{k}</span>
      <span className="flex-1 border-b border-dashed border-border/60" />
      <span className={cn('min-w-0 truncate text-right', mono && 'font-mono', tone === 'muted' && 'text-muted-foreground')}>
        {v}
      </span>
    </div>
  );
}
