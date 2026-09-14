'use client';

import * as React from 'react';
import type { ProvenanceKind } from '@/core/types';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export const PROVENANCE_COPY: Record<ProvenanceKind, { label: string; short: string; explanation: string }> = {
  extracted: {
    label: 'Extracted',
    short: 'EXT',
    explanation:
      'Read directly out of the file — a page number, a text run, a PDF info-dictionary field. Trustworthy: if this is wrong, the file itself is unusual.',
  },
  inferred: {
    label: 'Inferred',
    short: 'INF',
    explanation:
      'Guessed by RAGLab from layout or markup. Titles, headings, sections and language are all heuristics and are frequently wrong on messy documents. Check before relying on it for filtering.',
  },
  assigned: {
    label: 'Assigned',
    short: 'ASG',
    explanation:
      'Supplied by you or the application — tenantId, department, accessLevel, version. Reliable as configuration, but it says nothing about what the document actually contains.',
  },
};

const TONE: Record<ProvenanceKind, 'ok' | 'warn' | 'accent'> = {
  extracted: 'ok',
  inferred: 'warn',
  assigned: 'accent',
};

export function ProvenanceBadge({ kind, className }: { kind: ProvenanceKind; className?: string }) {
  const copy = PROVENANCE_COPY[kind];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={cn('inline-flex', className)}>
          <Badge variant={TONE[kind]}>{copy.short}</Badge>
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <span className="font-semibold">{copy.label}. </span>
        {copy.explanation}
      </TooltipContent>
    </Tooltip>
  );
}

export function ProvenanceLegend({ className }: { className?: string }) {
  return (
    <div className={cn('flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[10px] text-muted-foreground', className)}>
      {(Object.keys(PROVENANCE_COPY) as ProvenanceKind[]).map((kind) => (
        <span key={kind} className="flex items-center gap-1.5">
          <ProvenanceBadge kind={kind} />
          <span>{PROVENANCE_COPY[kind].label}</span>
        </span>
      ))}
    </div>
  );
}

/** Confidence rendered honestly: a number plus a word, never a bare percentage. */
export function ConfidenceTag({ value, detector }: { value: number; detector?: string }) {
  const label = value >= 0.85 ? 'high' : value >= 0.6 ? 'moderate' : 'low';
  const tone = value >= 0.85 ? 'text-ok' : value >= 0.6 ? 'text-warn' : 'text-destructive';
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={cn('tabular cursor-default text-[10px]', tone)}>
          {label} ({value.toFixed(2)})
        </span>
      </TooltipTrigger>
      <TooltipContent>
        RAGLab&apos;s confidence in this heuristic{detector ? ` (detector: ${detector})` : ''}. It is an estimate from
        the detector itself, not a measured accuracy.
      </TooltipContent>
    </Tooltip>
  );
}
