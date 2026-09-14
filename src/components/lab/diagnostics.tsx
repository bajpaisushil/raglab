'use client';

import * as React from 'react';
import { AlertTriangle, Info, XCircle } from 'lucide-react';
import type { Diagnostic, Severity } from '@/core/types';
import { cn } from '@/lib/utils';

const ICONS: Record<Severity, React.ElementType> = {
  info: Info,
  warn: AlertTriangle,
  error: XCircle,
};

const TONES: Record<Severity, string> = {
  info: 'text-muted-foreground',
  warn: 'text-warn',
  error: 'text-destructive',
};

export function DiagnosticLine({ diagnostic }: { diagnostic: Diagnostic }) {
  const Icon = ICONS[diagnostic.severity];
  return (
    <div className="flex items-start gap-2 py-1 text-[11px] leading-relaxed">
      <Icon className={cn('mt-0.5 h-3.5 w-3.5 shrink-0', TONES[diagnostic.severity])} />
      <div className="min-w-0 flex-1">
        <span className="text-foreground">{diagnostic.message}</span>
        <span className="ml-1.5 font-mono text-[10px] text-muted-foreground/70">{diagnostic.code}</span>
      </div>
    </div>
  );
}

export function DiagnosticList({
  diagnostics,
  emptyLabel = 'No warnings.',
  max,
  className,
}: {
  diagnostics: Diagnostic[];
  emptyLabel?: string;
  max?: number;
  className?: string;
}) {
  // Errors first, then warnings, then info — a long list should lead with what matters.
  const order: Severity[] = ['error', 'warn', 'info'];
  const sorted = [...diagnostics].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const shown = max ? sorted.slice(0, max) : sorted;

  if (diagnostics.length === 0) {
    return <p className={cn('py-2 text-[11px] text-muted-foreground', className)}>{emptyLabel}</p>;
  }

  return (
    <div className={cn('divide-y divide-border/60', className)}>
      {shown.map((d) => (
        <DiagnosticLine key={`${d.id}-${d.code}-${d.message}`} diagnostic={d} />
      ))}
      {max && sorted.length > max && (
        <p className="pt-1.5 text-[10px] text-muted-foreground">+{sorted.length - max} more</p>
      )}
    </div>
  );
}

export function SeverityCount({ diagnostics }: { diagnostics: Diagnostic[] }) {
  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  const warns = diagnostics.filter((d) => d.severity === 'warn').length;
  if (errors === 0 && warns === 0) return null;
  return (
    <span className="tabular flex items-center gap-2 text-[10px]">
      {errors > 0 && <span className="text-destructive">{errors} error{errors === 1 ? '' : 's'}</span>}
      {warns > 0 && <span className="text-warn">{warns} warning{warns === 1 ? '' : 's'}</span>}
    </span>
  );
}
