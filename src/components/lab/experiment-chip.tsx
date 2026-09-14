'use client';

import * as React from 'react';
import { Clock, Database, FileText, Layers, Plus, ChevronDown } from 'lucide-react';
import { useExperiment } from './experiment-context';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatNumber, remainingFrom } from '@/lib/utils';

/**
 * The always-visible experiment header. Its job is to make ephemerality
 * legible: what exists right now, and how long it has left.
 */
export function ExperimentChip() {
  const { experiment, experiments, switchExperiment, now, extendTtl, startDemo, busy } = useExperiment();

  if (!experiment) {
    return (
      <div className="flex items-center gap-2">
        <Badge variant="outline">No experiment</Badge>
        <Button size="xs" variant="ghost" onClick={() => void startDemo()} disabled={busy.any} className="gap-1">
          <Plus className="h-3 w-3" />
          Start demo
        </Button>
      </div>
    );
  }

  const remaining = remainingFrom(experiment.expiresAt, now);
  const msLeft = new Date(experiment.expiresAt).getTime() - now;
  const urgent = msLeft < 5 * 60_000;

  return (
    <div className="flex min-w-0 items-center gap-2">
      {experiments.length > 1 ? (
        <Select value={experiment.id} onValueChange={switchExperiment}>
          <SelectTrigger className="h-7 w-auto gap-1.5 border-none bg-surface-2 px-2 font-mono text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {experiments.map((e) => (
              <SelectItem key={e.id} value={e.id} className="font-mono text-xs">
                {e.id} — {e.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <span className="rounded bg-surface-2 px-2 py-1 font-mono text-xs font-medium">{experiment.id}</span>
      )}

      {experiment.source === 'demo' && <Badge variant="accent">Demo mode</Badge>}
      <Badge variant={experiment.status === 'indexed' ? 'ok' : 'outline'}>{experiment.status}</Badge>

      <div className="hidden items-center gap-3 text-[11px] text-muted-foreground sm:flex">
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="tabular flex items-center gap-1">
              <FileText className="h-3 w-3" />
              {experiment.counts.documents}
            </span>
          </TooltipTrigger>
          <TooltipContent>Documents held in this experiment</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="tabular flex items-center gap-1">
              <Layers className="h-3 w-3" />
              {formatNumber(experiment.counts.chunks)}
            </span>
          </TooltipTrigger>
          <TooltipContent>Chunks produced by the current chunking configuration</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="tabular flex items-center gap-1">
              <Database className="h-3 w-3" />
              {formatNumber(experiment.counts.vectors)}
            </span>
          </TooltipTrigger>
          <TooltipContent>
            Vectors currently indexed. Drops to zero whenever the chunking or embedding configuration changes, because
            the old index no longer describes the current chunks.
          </TooltipContent>
        </Tooltip>
      </div>

      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={() => extendTtl(30)}
            className={`tabular flex items-center gap-1 rounded px-1.5 py-1 text-[11px] transition-colors hover:bg-surface-2 ${
              urgent ? 'text-destructive' : 'text-muted-foreground'
            }`}
          >
            <Clock className="h-3 w-3" />
            {remaining}
            <ChevronDown className="h-2.5 w-2.5 opacity-50" />
          </button>
        </TooltipTrigger>
        <TooltipContent>
          Time until this experiment is automatically deleted. Click to add 30 minutes.
        </TooltipContent>
      </Tooltip>
    </div>
  );
}
