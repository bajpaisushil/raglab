'use client';

import * as React from 'react';
import type { TraceEvent } from '@/core/types';
import { useExperiment } from '@/components/lab/experiment-context';
import { NeedsExperiment } from '@/components/lab/needs-experiment';
import { PageHeader } from '@/components/lab/page-header';
import { RunStatus } from '@/components/lab/run-status';
import { DiagnosticList } from '@/components/lab/diagnostics';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { JsonView } from '@/components/ui/json-view';
import { EmptyState } from '@/components/ui/empty-state';
import { Stat, StatRow } from '@/components/ui/stat';
import { analyzeForWarnings } from '@/core/trace';
import { formatMs, cn } from '@/lib/utils';

const STATUS_TONE: Record<TraceEvent['status'], string> = {
  ok: 'bg-primary',
  warn: 'bg-warn',
  error: 'bg-destructive',
  skipped: 'bg-muted-foreground/40',
};

function formatOffset(ms: number): string {
  if (ms < 1000) return `${Math.round(ms).toString().padStart(2, '0')}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export default function TracePage() {
  const { experiment, trace, chunkSet, retrieval } = useExperiment();
  const [open, setOpen] = React.useState<string | null>(null);

  const warnings = React.useMemo(
    () =>
      experiment
        ? analyzeForWarnings({
            chunks: chunkSet?.chunks,
            retrieval: retrieval ?? undefined,
            config: experiment.config,
          })
        : [],
    [chunkSet, experiment, retrieval],
  );

  if (!experiment) {
    return (
      <>
        <PageHeader title="Execution Trace" />
        <NeedsExperiment requires="experiment" />
      </>
    );
  }

  const events = trace?.events ?? [];
  const totalMs = events.length > 0 ? Math.max(...events.map((e) => e.tOffsetMs + e.durationMs)) : 0;
  const slowest = [...events].sort((a, b) => b.durationMs - a.durationMs)[0];

  const byStage = events.reduce<Record<string, number>>((acc, e) => {
    acc[e.stage] = (acc[e.stage] ?? 0) + e.durationMs;
    return acc;
  }, {});
  const dominant = Object.entries(byStage).sort((a, b) => b[1] - a[1])[0];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Execution Trace"
        description="Every stage that ran for this experiment, in order, with what it cost."
      />
      <RunStatus />

      {events.length === 0 ? (
        <Card>
          <EmptyState
            title="Nothing has run yet"
            description="Add a document or run a query — every pipeline stage records itself here."
          />
        </Card>
      ) : (
        <>
          <StatRow>
            <Stat label="Events" value={events.length} sub={`${Object.keys(byStage).length} stages`} />
            <Stat label="Total" value={formatMs(totalMs)} sub="since experiment start" />
            <Stat
              label="Slowest step"
              value={slowest ? formatMs(slowest.durationMs) : '—'}
              sub={slowest?.label}
              tone="muted"
            />
            <Stat
              label="Dominant stage"
              value={dominant ? dominant[0] : '—'}
              sub={dominant ? formatMs(dominant[1]) : undefined}
              tone="muted"
            />
          </StatRow>

          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
            <Card>
              <CardHeader>
                <CardTitle>Timeline</CardTitle>
                <CardDescription>
                  Wall-clock timings from local providers in this browser. They say nothing about production latency
                  with a hosted embedding model and LLM.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-0.5">
                  {events.map((e) => {
                    const widthPct = totalMs > 0 ? Math.max(0.5, (e.durationMs / totalMs) * 100) : 0;
                    const offsetPct = totalMs > 0 ? (e.tOffsetMs / totalMs) * 100 : 0;
                    const isOpen = open === e.id;
                    return (
                      <div key={e.id}>
                        <button
                          type="button"
                          onClick={() => setOpen(isOpen ? null : e.id)}
                          className="flex w-full items-center gap-2 rounded px-1 py-1 text-left transition-colors hover:bg-surface-2"
                        >
                          <span className="tabular w-14 shrink-0 font-mono text-[10px] text-muted-foreground">
                            {formatOffset(e.tOffsetMs)}
                          </span>
                          <span className="w-16 shrink-0">
                            <Badge variant="outline">{e.stage}</Badge>
                          </span>
                          <span className="min-w-0 flex-1 truncate text-[11px]">{e.label}</span>
                          <span className="relative hidden h-1.5 w-32 shrink-0 overflow-hidden rounded-full bg-surface-2 sm:block">
                            <span
                              className={cn('absolute h-full rounded-full', STATUS_TONE[e.status])}
                              style={{ left: `${Math.min(99, offsetPct)}%`, width: `${Math.min(100 - offsetPct, widthPct)}%` }}
                            />
                          </span>
                          <span className="tabular w-14 shrink-0 text-right font-mono text-[10px]">
                            {formatMs(e.durationMs)}
                          </span>
                        </button>
                        {isOpen && e.detail && (
                          <div className="pb-1 pl-16 pr-1">
                            <JsonView data={e.detail} defaultOpenDepth={2} maxHeight="12rem" />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>

            <div className="space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle>Warnings</CardTitle>
                  <CardDescription>
                    Derived from the current configuration and the last run — the failure modes that degrade a pipeline
                    without throwing an error.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <DiagnosticList diagnostics={warnings} emptyLabel="Nothing to flag." />
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Recorded diagnostics</CardTitle>
                  <CardDescription>Raised by the pipeline itself while it ran.</CardDescription>
                </CardHeader>
                <CardContent>
                  <DiagnosticList
                    diagnostics={trace?.diagnostics ?? []}
                    emptyLabel="No diagnostics were recorded."
                    max={40}
                  />
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Time by stage</CardTitle>
                </CardHeader>
                <CardContent className="space-y-1">
                  {Object.entries(byStage)
                    .sort((a, b) => b[1] - a[1])
                    .map(([stage, ms]) => (
                      <div key={stage} className="tabular flex items-center justify-between text-[11px]">
                        <span className="text-muted-foreground">{stage}</span>
                        <span>{formatMs(ms)}</span>
                      </div>
                    ))}
                </CardContent>
              </Card>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
