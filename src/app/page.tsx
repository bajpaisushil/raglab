'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowRight, Blocks, Copy, Database, FileText, HardDriveDownload, Layers, ShieldQuestion, Sparkles, Trash2 } from 'lucide-react';
import { useExperiment } from '@/components/lab/experiment-context';
import { PageHeader } from '@/components/lab/page-header';
import { PipelineRail } from '@/components/lab/pipeline-rail';
import { UploadPanel } from '@/components/lab/upload-panel';
import { AskBox } from '@/components/lab/ask-box';
import { AnswererHint } from '@/components/lab/answerer-hint';
import { SetupGate } from '@/components/lab/setup-gate';
import { RunStatus } from '@/components/lab/run-status';
import { ProviderPicker } from '@/components/lab/provider-picker';
import { OfflinePanel } from '@/components/lab/offline-panel';
import { QuickTune } from '@/components/lab/quick-tune';
import { DiagnosticList } from '@/components/lab/diagnostics';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Stat, StatRow, KeyValue } from '@/components/ui/stat';
import { CodeBlock } from '@/components/ui/code-block';
import { formatBytes, formatMs, formatNumber, remainingFrom } from '@/lib/utils';
import { analyzeForWarnings } from '@/core/trace';

function Landing() {
  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <div className="space-y-2 text-center">
        <h1 className="text-xl font-semibold tracking-tight">A laboratory for your RAG pipeline</h1>
        <p className="mx-auto max-w-xl text-xs leading-relaxed text-muted-foreground">
          Upload a document, then watch what actually happens to it: how it is parsed, where the chunk boundaries fall,
          what metadata each chunk carries, which chunks a query retrieves and why, exactly what text reaches the model,
          and how the answer scores. Change one setting and compare.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Start an experiment</CardTitle>
          <CardDescription>
            The demo corpus needs no API key and runs entirely in your browser.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <UploadPanel />
        </CardContent>
      </Card>

      <div className="grid gap-3 sm:grid-cols-3">
        {[
          {
            icon: Blocks,
            title: 'Four chunking strategies',
            body: 'Fixed, recursive, sentence and structure-aware — side by side on the same document, with the statistics that tell them apart.',
          },
          {
            icon: Database,
            title: 'The whole retrieval funnel',
            body: 'Total chunks, metadata filter, vector search, threshold, reranking, final context — with the count removed at every step.',
          },
          {
            icon: ShieldQuestion,
            title: 'Honest evaluation',
            body: 'Retrieval and answer metrics, each labelled heuristic or exact, each stating what it cannot see.',
          },
        ].map((f) => (
          <Card key={f.title}>
            <CardContent className="space-y-1.5 py-4">
              <f.icon className="h-4 w-4 text-primary" />
              <div className="text-xs font-medium">{f.title}</div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">{f.body}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader>
          <CardTitle>What happens to your document</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <CodeBlock copyable={false} maxHeight="none">
{`Browser
   ↓  parsed, chunked, embedded and searched in this tab
Temporary in-memory experiment  (exp_XXXXX)
   ↓  automatically deleted when the timer runs out
Gone`}
          </CodeBlock>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            RAGLab has no document database. With the default local providers nothing is uploaded anywhere — the
            pipeline runs in this browser tab. If you deliberately select an external embedding or answer provider, the
            question and the retrieved chunk text are sent to that vendor, and the provider picker says so.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

export default function DashboardPage() {
  const {
    experiment,
    chunkSet,
    documents,
    retrieval,
    answer,
    engine,
    evaluations,
    now,
    deleteExperiment,
    cloneExperiment,
    installAndUseLocalLLM,
    useExtractiveBaseline,
    localLLMReady,
    busy,
  } = useExperiment();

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
        <RunStatus />
        <Landing />
      </>
    );
  }

  const cfg = experiment.config;

  return (
    <div className="space-y-4">
      <PageHeader
        title={experiment.label}
        description={
          <>
            Experiment <span className="font-mono">{experiment.id}</span>
            {experiment.clonedFrom && (
              <>
                {' '}
                cloned from <span className="font-mono">{experiment.clonedFrom}</span>
              </>
            )}{' '}
            · expires in {remainingFrom(experiment.expiresAt, now)} · approximately{' '}
            {formatBytes(engine?.approximateBytes ?? 0)} held in memory
          </>
        }
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void cloneExperiment()} disabled={busy.any} className="gap-1.5">
              <Copy className="h-3.5 w-3.5" />
              Clone
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void deleteExperiment()}
              disabled={busy.any}
              className="gap-1.5 text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete now
            </Button>
          </>
        }
      />

      <RunStatus />
      <PipelineRail />

      <StatRow>
        <Stat label="Documents" value={formatNumber(experiment.counts.documents)} sub={`${formatNumber(experiment.counts.blocks)} blocks`} />
        <Stat
          label="Chunks"
          value={formatNumber(experiment.counts.chunks)}
          sub={chunkSet ? `avg ~${Math.round(chunkSet.stats.avgTokens)} tokens` : 'not chunked'}
        />
        <Stat
          label="Vectors"
          value={formatNumber(experiment.counts.vectors)}
          tone={experiment.counts.vectors === 0 ? 'warn' : 'default'}
          sub={experiment.counts.vectors === 0 ? 'index is stale' : cfg.providers.embedding}
        />
        <Stat
          label="Last query"
          value={retrieval ? formatMs(retrieval.timings.totalMs) : '—'}
          sub={retrieval ? `${retrieval.results.filter((r) => r.includedInContext).length} chunks in context` : 'no query yet'}
        />
      </StatRow>

      <SetupGate />

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <Card>
            <CardHeader>
              <CardTitle>Ask the index</CardTitle>
              <CardDescription>
                Runs the full retrieval pipeline. Open the Retrieval page to inspect every stage.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <AskBox />
              <AnswererHint />
              {answer && (() => {
                const failed = answer.diagnostics.some((d) => d.code === 'answer.llm_failed');
                return (
                  <div
                    className={
                      failed
                        ? 'space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3'
                        : 'space-y-2 rounded-md border border-border bg-surface-2 p-3'
                    }
                  >
                    <div className="flex items-center gap-2">
                      <Badge variant={failed ? 'danger' : answer.abstained ? 'warn' : 'ok'}>
                        {failed ? 'failed' : answer.abstained ? 'abstained' : 'answered'}
                      </Badge>
                      <span className="text-[10px] text-muted-foreground">
                        {answer.llmProviderId} · {formatMs(answer.llmMs)}
                        {answer.isDeterministic && ' · deterministic'}
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap text-xs leading-relaxed">{answer.answer}</p>
                    {failed && (
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-destructive/20 pt-2">
                        <Button
                          size="xs"
                          disabled={busy.any}
                          onClick={() => void installAndUseLocalLLM(true)}
                          className="gap-1"
                        >
                          <HardDriveDownload className="h-3 w-3" />
                          {localLLMReady ? 'Use local Qwen2.5-0.5B' : 'Install local model (Qwen2.5-0.5B · ~483 MB)'}
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy.any}
                          onClick={() => void useExtractiveBaseline(true)}
                          className="gap-1"
                        >
                          <Sparkles className="h-3 w-3" />
                          Use instant extractive baseline
                        </Button>
                      </div>
                    )}
                    {answer.citations.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 border-t border-border pt-2">
                        {answer.citations.map((c) => (
                          <Badge key={`${c.citationLabel}-${c.chunkId}`} variant="outline">
                            {c.citationLabel} {c.documentName}
                            {c.page !== undefined && ` p.${c.page}`}
                          </Badge>
                        ))}
                      </div>
                    )}
                    <Link
                      href="/retrieval"
                      className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                    >
                      Inspect retrieval and the exact prompt
                      <ArrowRight className="h-3 w-3" />
                    </Link>
                  </div>
                );
              })()}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Warnings</CardTitle>
              <CardDescription>
                Computed from the current configuration and the last run. These are the failure modes that silently
                degrade a RAG pipeline.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <DiagnosticList diagnostics={warnings} emptyLabel="Nothing to flag in the current configuration." />
            </CardContent>
          </Card>
        </div>

        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle>Tune</CardTitle>
              <CardDescription>
                Applies immediately and rebuilds the chunks. Ask the same question again to see what changed.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <QuickTune />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Providers</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <ProviderPicker />
              <div className="border-t border-border pt-3">
                <OfflinePanel />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Documents</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              {documents.map((d) => (
                <Link
                  key={d.id}
                  href="/document"
                  className="flex items-center gap-2 rounded-md border border-border px-2 py-1.5 transition-colors hover:border-primary/50"
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11px] font-medium">{d.name}</div>
                    <div className="tabular text-[10px] text-muted-foreground">
                      {formatNumber(d.stats.sections)} sections · {formatNumber(d.stats.estimatedTokens)} est. tokens
                    </div>
                  </div>
                </Link>
              ))}
              <UploadPanel compact />
            </CardContent>
          </Card>

          {evaluations.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Evaluation</CardTitle>
              </CardHeader>
              <CardContent className="space-y-0.5">
                {evaluations[evaluations.length - 1].aggregate
                  .filter((m) => m.id !== 'latency_ms')
                  .slice(0, 5)
                  .map((m) => (
                    <KeyValue
                      key={m.id}
                      k={m.label}
                      v={m.value === null ? '—' : `${Math.round(m.value * 100)}%`}
                    />
                  ))}
                <div className="pt-2">
                  <Link
                    href="/comparison"
                    className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                  >
                    Compare configurations
                    <ArrowRight className="h-3 w-3" />
                  </Link>
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
        <Layers className="h-3 w-3" />
        Chunk counts and vectors are held in memory for this tab only and are released when the experiment is deleted or
        expires.
      </div>
    </div>
  );
}
