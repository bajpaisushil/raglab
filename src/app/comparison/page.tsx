'use client';

import * as React from 'react';
import { Copy, Info, Minus, TrendingDown, TrendingUp } from 'lucide-react';
import { useExperiment } from '@/components/lab/experiment-context';
import { NeedsExperiment } from '@/components/lab/needs-experiment';
import { PageHeader } from '@/components/lab/page-header';
import { RunStatus } from '@/components/lab/run-status';
import { ComparisonChart, MAX_CHART_SERIES } from '@/components/lab/charts';
import { MetricKindBadge, MetricsNote } from '@/components/lab/metric-display';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { compareRuns } from '@/core/evaluation';
import { formatMs, cn } from '@/lib/utils';

const PRESETS: { label: string; description: string; overrides: Record<string, unknown> }[] = [
  {
    label: 'Larger chunks',
    description: 'chunk size 900, overlap 120',
    overrides: { chunking: { chunkSize: 900, chunkOverlap: 120 } },
  },
  {
    label: 'Structure-aware',
    description: 'structure strategy, headings kept with body',
    overrides: { chunking: { strategy: 'structure', keepHeadingWithBody: true } },
  },
  {
    label: 'Hybrid + rerank',
    description: 'hybrid retrieval with reranking on',
    overrides: { retrieval: { mode: 'hybrid', rerankEnabled: true, rerankTopN: 3 } },
  },
  {
    label: 'Smaller chunks',
    description: 'chunk size 250, overlap 25',
    overrides: { chunking: { chunkSize: 250, chunkOverlap: 25 } },
  },
];

function formatCell(value: number | null, metricId: string): string {
  if (value === null) return '—';
  if (metricId === 'latency_ms') return formatMs(value);
  return `${Math.round(value * 100)}%`;
}

export default function ComparisonPage() {
  const { experiment, allEvaluations, cloneExperiment, busy, experiments } = useExperiment();
  const [selected, setSelected] = React.useState<string[]>([]);

  const runs = allEvaluations;
  const chosen = React.useMemo(() => {
    if (selected.length > 0) return runs.filter((r) => selected.includes(r.id));
    // Default to the most recent run from each distinct experiment.
    const byExperiment = new Map<string, (typeof runs)[number]>();
    runs.forEach((r) => byExperiment.set(r.experimentId, r));
    return [...byExperiment.values()];
  }, [runs, selected]);

  const report = React.useMemo(() => (chosen.length > 0 ? compareRuns(chosen) : null), [chosen]);

  if (!experiment) {
    return (
      <>
        <PageHeader title="Comparison" />
        <NeedsExperiment requires="experiment" />
      </>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Comparison"
        description="Clone the experiment, change one thing, run the same evaluation set, and see what actually moved."
      />
      <RunStatus />

      <Card>
        <CardHeader>
          <CardTitle>Clone with a change</CardTitle>
          <CardDescription>
            A clone reuses the same parsed documents and evaluation cases, so the only difference is the setting you
            changed. It gets its own experiment id, namespace and expiry.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <Button
              key={p.label}
              variant="outline"
              size="sm"
              disabled={busy.any}
              onClick={() =>
                void cloneExperiment(
                  p.overrides as Parameters<typeof cloneExperiment>[0],
                  `${experiment.label} · ${p.label}`,
                )
              }
              className="h-auto flex-col items-start gap-0.5 py-1.5"
            >
              <span className="flex items-center gap-1.5 text-[11px] font-medium">
                <Copy className="h-3 w-3" />
                {p.label}
              </span>
              <span className="font-mono text-[10px] font-normal text-muted-foreground">{p.description}</span>
            </Button>
          ))}
        </CardContent>
      </Card>

      {runs.length === 0 ? (
        <Card>
          <EmptyState
            title="No evaluation runs to compare"
            description="Run the evaluation set on this experiment, clone it with a different configuration, and run it again. Two runs of the same cases is the minimum for a comparison to mean anything."
          />
        </Card>
      ) : (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Runs</CardTitle>
              <CardDescription>
                {runs.length} evaluation run{runs.length === 1 ? '' : 's'} across {experiments.length} experiment
                {experiments.length === 1 ? '' : 's'} in this session.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-1.5">
              {runs.map((r) => {
                const active = chosen.some((c) => c.id === r.id);
                return (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() =>
                      setSelected((s) =>
                        s.includes(r.id)
                          ? s.filter((x) => x !== r.id)
                          : [...(s.length > 0 ? s : chosen.map((c) => c.id)), r.id],
                      )
                    }
                    className={cn(
                      'flex flex-col items-start gap-0.5 rounded-md border px-2 py-1 text-left transition-colors',
                      active ? 'border-primary bg-primary/10' : 'border-border hover:border-primary/50',
                    )}
                  >
                    <span className="text-[11px] font-medium">{r.experimentLabel}</span>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {r.configSummary.strategy}/{r.configSummary.chunkSize} · {r.configSummary.retrievalMode} · k=
                      {r.configSummary.topK}
                      {r.configSummary.reranking ? ' · rerank' : ''}
                    </span>
                    <span className="tabular text-[10px] text-muted-foreground">
                      {r.caseResults.length} cases · {new Date(r.finishedAt).toLocaleTimeString()}
                    </span>
                  </button>
                );
              })}
            </CardContent>
          </Card>

          {report && report.runs.length > 0 && (
            <>
              {report.notes.length > 0 && (
                <div className="space-y-1 rounded-md border border-warn/40 bg-warn/5 px-3 py-2">
                  {report.notes.map((n) => (
                    <div key={n} className="flex items-start gap-2 text-[11px] leading-relaxed">
                      <Info className="mt-0.5 h-3 w-3 shrink-0 text-warn" />
                      <span>{n}</span>
                    </div>
                  ))}
                </div>
              )}

              {report.differingConfigKeys.length > 0 && (
                <Card>
                  <CardHeader>
                    <CardTitle>What differs</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Setting</TableHead>
                          {report.runs.map((r) => (
                            <TableHead key={r.id} className="text-right">
                              {r.label}
                            </TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {report.differingConfigKeys.map((key) => (
                          <TableRow key={key}>
                            <TableCell className="font-mono text-[11px]">{key}</TableCell>
                            {report.runs.map((r) => (
                              <TableCell key={r.id} className="tabular text-right font-mono text-[11px]">
                                {String(r.configSummary[key] ?? '—')}
                              </TableCell>
                            ))}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>
              )}

              {report.runs.length >= 2 && (
                <Card>
                  <CardHeader>
                    <CardTitle>Metrics</CardTitle>
                    <CardDescription>
                      Higher is better except latency. The table is the source of truth; the chart shows at most{' '}
                      {MAX_CHART_SERIES} runs.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <ComparisonChart report={report} />
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Metric</TableHead>
                          <TableHead>Kind</TableHead>
                          {report.runs.map((r) => (
                            <TableHead key={r.id} className="text-right">
                              {r.label}
                            </TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {report.rows.map((row) => (
                          <TableRow key={row.metricId}>
                            <TableCell className="font-medium">{row.label}</TableCell>
                            <TableCell>
                              <MetricKindBadge kind={row.kind} />
                            </TableCell>
                            {report.runs.map((r) => {
                              const value = row.values[r.id] ?? null;
                              const best = row.bestRunId === r.id;
                              return (
                                <TableCell
                                  key={r.id}
                                  className={cn('tabular text-right', best && 'font-semibold text-ok')}
                                >
                                  <span className="inline-flex items-center justify-end gap-1">
                                    {formatCell(value, row.metricId)}
                                    {best &&
                                      (row.lowerIsBetter ? (
                                        <TrendingDown className="h-3 w-3" />
                                      ) : (
                                        <TrendingUp className="h-3 w-3" />
                                      ))}
                                    {value === null && <Minus className="h-3 w-3 text-muted-foreground" />}
                                  </span>
                                </TableCell>
                              );
                            })}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                    <MetricsNote />
                  </CardContent>
                </Card>
              )}

              {report.runs.length < 2 && (
                <Card>
                  <EmptyState
                    title="Only one run selected"
                    description="Clone the experiment with a different configuration and run the same evaluation set to compare."
                    action={<Badge variant="outline">select two or more runs above</Badge>}
                  />
                </Card>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
