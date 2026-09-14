'use client';

import * as React from 'react';
import type { MetricKind, MetricScore } from '@/core/types';
import { METRIC_INFO } from '@/core/evaluation';
import { Badge } from '@/components/ui/badge';
import { Meter } from '@/components/ui/progress';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { formatMs, cn } from '@/lib/utils';

const KIND_COPY: Record<MetricKind, { label: string; variant: 'outline' | 'warn' | 'ok'; explanation: string }> = {
  heuristic: {
    label: 'heuristic',
    variant: 'warn',
    explanation:
      'Computed by a rule, not measured against human judgement. Useful for comparing two configurations on the same data; not a statement of absolute quality.',
  },
  'llm-judge': {
    label: 'LLM judge',
    variant: 'outline',
    explanation:
      "A model's opinion of the output. Reflects that model's biases, is not reproducible across versions, and costs money per case.",
  },
  exact: {
    label: 'exact',
    variant: 'ok',
    explanation: 'Directly measured, not estimated.',
  },
};

export function MetricKindBadge({ kind }: { kind: MetricKind }) {
  const copy = KIND_COPY[kind];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">
          <Badge variant={copy.variant}>{copy.label}</Badge>
        </span>
      </TooltipTrigger>
      <TooltipContent>{copy.explanation}</TooltipContent>
    </Tooltip>
  );
}

export function formatMetricValue(metric: MetricScore): string {
  if (metric.value === null) return '—';
  if (metric.id === 'latency_ms') return formatMs(metric.value);
  return `${Math.round(metric.value * 100)}%`;
}

export function MetricRow({ metric, showBar = true }: { metric: MetricScore; showBar?: boolean }) {
  const info = METRIC_INFO[metric.id];
  const isLatency = metric.id === 'latency_ms';
  return (
    <div className="space-y-1 border-b border-border/60 py-1.5 last:border-0">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="cursor-default text-[11px] font-medium">{metric.label}</span>
          </TooltipTrigger>
          <TooltipContent>
            <span className="block">{metric.explanation}</span>
            {info?.limitation && (
              <span className="mt-1 block text-warn">Cannot see: {info.limitation}</span>
            )}
          </TooltipContent>
        </Tooltip>
        <MetricKindBadge kind={metric.kind} />
        <span
          className={cn(
            'tabular ml-auto text-[11px] font-semibold',
            metric.value === null && 'text-muted-foreground',
          )}
        >
          {formatMetricValue(metric)}
        </span>
      </div>
      {showBar && metric.value !== null && !isLatency && <Meter value={metric.value} />}
      {metric.value === null && metric.notApplicableReason && (
        <p className="text-[10px] leading-relaxed text-muted-foreground">{metric.notApplicableReason}</p>
      )}
      {metric.confidence === 'low' && metric.value !== null && (
        <p className="text-[10px] leading-relaxed text-warn">
          Low confidence — {metric.explanation}
        </p>
      )}
    </div>
  );
}

export function MetricsNote() {
  return (
    <p className="rounded-md border border-border bg-surface-2 px-2.5 py-2 text-[10px] leading-relaxed text-muted-foreground">
      These scores are computed by rules, not by measurement against human labels. They are meaningful for comparing two
      configurations on the same evaluation set and misleading as absolute statements of quality. Hover any metric to
      see exactly what it measures and what it cannot see.
    </p>
  );
}
