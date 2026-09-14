'use client';

import * as React from 'react';
import { Download, Play, Plus, Upload, X } from 'lucide-react';
import type { EvaluationCase } from '@/core/types';
import { useExperiment } from '@/components/lab/experiment-context';
import { NeedsExperiment } from '@/components/lab/needs-experiment';
import { PageHeader } from '@/components/lab/page-header';
import { RunStatus } from '@/components/lab/run-status';
import { MetricRow, MetricsNote, formatMetricValue } from '@/components/lab/metric-display';
import { RetrievedChunkCard, ContextInspector } from '@/components/lab/retrieval-inspector';
import { DiagnosticList } from '@/components/lab/diagnostics';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EmptyState } from '@/components/ui/empty-state';
import { Stat, StatRow } from '@/components/ui/stat';
import { formatMs } from '@/lib/utils';

let caseCounter = 0;

function CaseEditor({
  cases,
  onChange,
  disabled,
}: {
  cases: EvaluationCase[];
  onChange: (cases: EvaluationCase[]) => void;
  disabled: boolean;
}) {
  const update = (id: string, patch: Partial<EvaluationCase>) =>
    onChange(cases.map((c) => (c.id === id ? { ...c, ...patch } : c)));

  const add = () => {
    caseCounter += 1;
    onChange([...cases, { id: `case_${caseCounter}_${cases.length}`, question: '', expectedAnswer: '', expectedSources: [] }]);
  };

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(cases, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'raglab-evaluation-cases.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const importJson = (file: File) => {
    void file.text().then((text) => {
      try {
        const parsed = JSON.parse(text) as EvaluationCase[];
        if (!Array.isArray(parsed)) throw new Error('not an array');
        onChange(
          parsed.slice(0, 50).map((c, i) => ({
            id: typeof c.id === 'string' ? c.id : `imported_${i}`,
            question: String(c.question ?? ''),
            expectedAnswer: c.expectedAnswer ? String(c.expectedAnswer) : undefined,
            expectedSources: Array.isArray(c.expectedSources) ? c.expectedSources.map(String) : undefined,
            tags: Array.isArray(c.tags) ? c.tags.map(String) : undefined,
          })),
        );
      } catch {
        /* An invalid file leaves the current set untouched. */
      }
    });
  };

  const fileRef = React.useRef<HTMLInputElement>(null);

  return (
    <div className="space-y-2.5">
      {cases.map((c, i) => (
        <div key={c.id} className="space-y-1.5 rounded-md border border-border bg-surface p-2.5">
          <div className="flex items-center gap-2">
            <span className="tabular shrink-0 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px]">#{i + 1}</span>
            <Input
              value={c.question}
              placeholder="Question"
              disabled={disabled}
              onChange={(e) => update(c.id, { question: e.target.value })}
              className="h-7 flex-1 text-[11px]"
            />
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Remove case"
              disabled={disabled}
              onClick={() => onChange(cases.filter((x) => x.id !== c.id))}
            >
              <X className="h-3 w-3" />
            </Button>
          </div>
          <div className="grid gap-1.5 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${c.id}-ans`}>Expected answer</Label>
              <Textarea
                id={`${c.id}-ans`}
                value={c.expectedAnswer ?? ''}
                placeholder="24 days"
                disabled={disabled}
                onChange={(e) => update(c.id, { expectedAnswer: e.target.value })}
                className="min-h-[48px] text-[11px]"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${c.id}-src`}>Expected sources (one per line)</Label>
              <Textarea
                id={`${c.id}-src`}
                value={(c.expectedSources ?? []).join('\n')}
                placeholder={'Employee Handbook\npage 3'}
                disabled={disabled}
                onChange={(e) =>
                  update(c.id, {
                    expectedSources: e.target.value
                      .split('\n')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  })
                }
                className="min-h-[48px] font-mono text-[11px]"
              />
            </div>
          </div>
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="xs" onClick={add} disabled={disabled} className="gap-1">
          <Plus className="h-3 w-3" />
          Add case
        </Button>
        <Button variant="ghost" size="xs" onClick={exportJson} disabled={cases.length === 0} className="gap-1">
          <Download className="h-3 w-3" />
          Export
        </Button>
        <Button variant="ghost" size="xs" onClick={() => fileRef.current?.click()} disabled={disabled} className="gap-1">
          <Upload className="h-3 w-3" />
          Import
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) importJson(f);
            e.target.value = '';
          }}
        />
      </div>

      <p className="text-[10px] leading-relaxed text-muted-foreground">
        Leave <span className="font-mono">expected answer</span> or{' '}
        <span className="font-mono">expected sources</span> blank and the metrics that need them report
        &ldquo;not applicable&rdquo; rather than scoring zero — a case that cannot be measured should not look like a
        failure.
      </p>
    </div>
  );
}

export default function EvaluationPage() {
  const { experiment, evaluations, runEvaluation, setEvaluationCases, busy } = useExperiment();
  const [selectedCase, setSelectedCase] = React.useState<string | null>(null);

  if (!experiment) {
    return (
      <>
        <PageHeader title="Evaluation" />
        <NeedsExperiment requires="experiment" />
      </>
    );
  }

  const cases = experiment.evaluationCases;
  const latest = evaluations[evaluations.length - 1];
  const caseResult = latest?.caseResults.find((c) => c.caseId === selectedCase) ?? latest?.caseResults[0];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Evaluation"
        description="Run a fixed set of questions against the current configuration, so changes can be judged rather than guessed."
        actions={
          <Button
            size="sm"
            onClick={() => void runEvaluation()}
            disabled={busy.any || cases.length === 0}
            className="gap-1.5"
          >
            <Play className="h-3.5 w-3.5" />
            Run {cases.length} case{cases.length === 1 ? '' : 's'}
          </Button>
        }
      />
      <RunStatus />

      <div className="grid gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
        <Card>
          <CardHeader>
            <CardTitle>Test cases</CardTitle>
            <CardDescription>
              {experiment.source === 'demo'
                ? 'The demo set includes cases designed to fail under a poor configuration — an evaluation set where everything always passes teaches nothing.'
                : 'Add the questions your users actually ask.'}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <CaseEditor cases={cases} onChange={setEvaluationCases} disabled={busy.any} />
          </CardContent>
        </Card>

        <div className="min-w-0 space-y-4">
          {!latest ? (
            <Card>
              <EmptyState
                title="No evaluation has been run"
                description="Run the case set to see retrieval and answer metrics for the current configuration."
                action={
                  <Button onClick={() => void runEvaluation()} disabled={busy.any || cases.length === 0} className="gap-1.5">
                    <Play className="h-3.5 w-3.5" />
                    Run evaluation
                  </Button>
                }
              />
            </Card>
          ) : (
            <>
              <Card>
                <CardHeader>
                  <CardTitle>Aggregate</CardTitle>
                  <CardDescription>
                    {latest.caseResults.length} cases · {formatMs(latest.totalLatencyMs)} total · median{' '}
                    {formatMs(latest.medianLatencyMs)} per case
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <StatRow>
                    {latest.aggregate
                      .filter((m) => m.id !== 'latency_ms')
                      .slice(0, 4)
                      .map((m) => (
                        <Stat
                          key={m.id}
                          label={m.label}
                          value={formatMetricValue(m)}
                          sub={m.kind}
                          tone={m.value === null ? 'muted' : m.value >= 0.8 ? 'ok' : m.value >= 0.5 ? 'default' : 'warn'}
                        />
                      ))}
                  </StatRow>
                  <div>
                    {latest.aggregate.map((m) => (
                      <MetricRow key={m.id} metric={m} />
                    ))}
                  </div>
                  <MetricsNote />
                  <DiagnosticList diagnostics={latest.diagnostics} emptyLabel="" />
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Per case</CardTitle>
                  <CardDescription>Select a case to inspect exactly what it retrieved and answered.</CardDescription>
                </CardHeader>
                <CardContent className="space-y-2">
                  <div className="flex flex-wrap gap-1.5">
                    {latest.caseResults.map((c, i) => {
                      const active = (selectedCase ?? latest.caseResults[0].caseId) === c.caseId;
                      const groundedness = c.metrics.find((m) => m.id === 'groundedness');
                      return (
                        <button
                          key={c.caseId}
                          type="button"
                          onClick={() => setSelectedCase(c.caseId)}
                          className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors ${
                            active ? 'border-primary bg-primary/10 text-primary' : 'border-border hover:border-primary/50'
                          }`}
                        >
                          <span className="tabular">#{i + 1}</span>
                          <span className="max-w-[12rem] truncate">{c.question}</span>
                          {groundedness?.value !== null && groundedness?.value !== undefined && (
                            <Badge variant={groundedness.value >= 0.7 ? 'ok' : 'warn'}>
                              {Math.round(groundedness.value * 100)}%
                            </Badge>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {caseResult && (
                    <Tabs defaultValue="answer" className="pt-1">
                      <TabsList>
                        <TabsTrigger value="answer">Answer</TabsTrigger>
                        <TabsTrigger value="metrics">Metrics</TabsTrigger>
                        <TabsTrigger value="retrieved">Retrieved</TabsTrigger>
                        <TabsTrigger value="context">Context</TabsTrigger>
                      </TabsList>

                      <TabsContent value="answer" className="space-y-2">
                        <div className="rounded-md border border-border bg-surface-2 p-3">
                          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                            Question
                          </div>
                          <p className="text-xs">{caseResult.question}</p>
                        </div>
                        <div className="rounded-md border border-border bg-surface-2 p-3">
                          <div className="mb-1 flex items-center gap-2">
                            <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                              Answer
                            </span>
                            <Badge variant={caseResult.run.abstained ? 'warn' : 'ok'}>
                              {caseResult.run.abstained ? 'abstained' : 'answered'}
                            </Badge>
                            <span className="tabular ml-auto text-[10px] text-muted-foreground">
                              {formatMs(caseResult.latencyMs)}
                            </span>
                          </div>
                          <p className="whitespace-pre-wrap text-xs leading-relaxed">{caseResult.answer}</p>
                        </div>
                      </TabsContent>

                      <TabsContent value="metrics">
                        {caseResult.metrics.map((m) => (
                          <MetricRow key={m.id} metric={m} />
                        ))}
                      </TabsContent>

                      <TabsContent value="retrieved" className="space-y-1.5">
                        {caseResult.run.retrieval.results.map((r) => (
                          <RetrievedChunkCard key={r.chunkId} result={r} />
                        ))}
                      </TabsContent>

                      <TabsContent value="context">
                        {caseResult.run.retrieval.context ? (
                          <ContextInspector context={caseResult.run.retrieval.context} />
                        ) : (
                          <p className="py-4 text-center text-[11px] text-muted-foreground">
                            Nothing reached the context for this case.
                          </p>
                        )}
                      </TabsContent>
                    </Tabs>
                  )}
                </CardContent>
              </Card>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
