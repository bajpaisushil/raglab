'use client';

import * as React from 'react';
import { ArrowDown, HardDriveDownload, Sparkles } from 'lucide-react';
import { useExperiment } from '@/components/lab/experiment-context';
import { NeedsExperiment } from '@/components/lab/needs-experiment';
import { PageHeader } from '@/components/lab/page-header';
import { RunStatus } from '@/components/lab/run-status';
import { ContextControls } from '@/components/lab/context-controls';
import { AskBox } from '@/components/lab/ask-box';
import { RetrievalControls } from '@/components/lab/retrieval-controls';
import {
  ContextInspector,
  QueryEmbeddingCard,
  RetrievalFunnel,
  RetrievalSummaryCard,
  RetrievalTimings,
  RetrievedChunkCard,
} from '@/components/lab/retrieval-inspector';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EmptyState } from '@/components/ui/empty-state';
import { InfoHint } from '@/components/ui/tooltip';
import { formatMs, formatNumber } from '@/lib/utils';

/** The stage-by-stage trace the spec calls the Retrieval Inspector. */
function StageRail({ label, detail }: { label: string; detail: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="rounded-md border border-border bg-surface px-2.5 py-1.5">
        <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</div>
        <div className="mt-0.5 text-[11px] leading-relaxed">{detail}</div>
      </div>
      <div className="flex justify-center">
        <ArrowDown className="h-3 w-3 text-muted-foreground/50" />
      </div>
    </div>
  );
}

export default function RetrievalPage() {
  const {
    experiment,
    retrieval,
    retrievalIsStale,
    answer,
    busy,
    localLLMReady,
    installAndUseLocalLLM,
    useExtractiveBaseline,
  } = useExperiment();

  if (!experiment) {
    return (
      <>
        <PageHeader title="Retrieval" />
        <NeedsExperiment requires="experiment" />
      </>
    );
  }

  const included = retrieval?.results.filter((r) => r.includedInContext) ?? [];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Retrieval"
        description="Every stage between a question and the text the model reads — including what was dropped and why."
      />
      <RunStatus />

      {retrieval && retrievalIsStale && (
        <div className="rounded-md border border-warn/40 bg-warn/5 px-3 py-2 text-[11px] leading-relaxed">
          The configuration has changed since this run. Everything below still shows the settings that actually
          produced it — run the query again to see the effect of your change.
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[19rem_minmax(0,1fr)]">
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Configuration</CardTitle>
              <CardDescription>Changes apply to the next query.</CardDescription>
            </CardHeader>
            <CardContent>
              <RetrievalControls />
            </CardContent>
          </Card>

          {retrieval && (
            <Card>
              <CardHeader>
                <CardTitle>Timings</CardTitle>
                <CardDescription>Local providers — not representative of production latency.</CardDescription>
              </CardHeader>
              <CardContent>
                <RetrievalTimings run={retrieval} />
              </CardContent>
            </Card>
          )}
        </div>

        <div className="min-w-0 space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Query</CardTitle>
            </CardHeader>
            <CardContent>
              <AskBox autoFocus />
            </CardContent>
          </Card>

          {!retrieval ? (
            <Card>
              <EmptyState
                title="No query has been run"
                description="Ask a question above to populate the inspector. Every stage of the pipeline will be broken out here."
              />
            </Card>
          ) : (
            <>
              <div className="grid gap-4 xl:grid-cols-2">
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-1.5">
                      Pipeline
                      <InfoHint>
                        The sequence that produced this result, in the order it ran. Each step is a place where the
                        right chunk can be lost.
                      </InfoHint>
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <StageRail label="User query" detail={<span className="font-mono">{retrieval.query}</span>} />
                    <StageRail
                      label="Query embedding"
                      detail={
                        retrieval.queryVectorDimensions
                          ? `Generated · ${retrieval.queryVectorDimensions} dimensions · ${retrieval.embeddingProviderId}`
                          : 'Skipped — keyword mode matches terms directly'
                      }
                    />
                    <StageRail
                      label="Metadata filter"
                      detail={
                        retrieval.config.metadataFilterEnabled
                          ? retrieval.funnel.stages.find((s) => s.id === 'metadataFilter')?.detail || 'applied'
                          : 'Disabled — every chunk is a candidate'
                      }
                    />
                    <StageRail
                      label="Search"
                      detail={`${retrieval.config.mode} · top K = ${retrieval.config.topK} · ${retrieval.vectorStoreId}`}
                    />
                    <StageRail
                      label="Threshold"
                      detail={`Similarity ≥ ${retrieval.config.similarityThreshold.toFixed(2)} · ${
                        retrieval.funnel.stages.find((s) => s.id === 'threshold')?.count ?? 0
                      } survived`}
                    />
                    <StageRail
                      label="Reranker"
                      detail={
                        retrieval.config.rerankEnabled
                          ? `${retrieval.rerankerId} · keeping ${retrieval.config.rerankTopN}`
                          : 'Disabled'
                      }
                    />
                    <div className="rounded-md border border-ok/40 bg-ok/5 px-2.5 py-1.5">
                      <div className="text-[10px] font-semibold uppercase tracking-wide text-ok">Final context</div>
                      <div className="mt-0.5 text-[11px]">
                        {included.length} chunk{included.length === 1 ? '' : 's'} ·{' '}
                        {formatNumber(retrieval.context?.estimatedTokens ?? 0)} estimated tokens
                      </div>
                    </div>
                  </CardContent>
                </Card>

                <div className="space-y-4">
                  <Card>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-1.5">
                        Funnel
                        <InfoHint>
                          How many candidates survived each stage. A stage that removes almost everything is where to
                          look first when retrieval goes wrong.
                        </InfoHint>
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      <RetrievalFunnel run={retrieval} />
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader>
                      <CardTitle>Query embedding</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <QueryEmbeddingCard run={retrieval} />
                    </CardContent>
                  </Card>
                </div>
              </div>

              <Tabs defaultValue="results">
                <TabsList>
                  <TabsTrigger value="results">Results ({retrieval.results.length})</TabsTrigger>
                  <TabsTrigger value="context">LLM context ({included.length})</TabsTrigger>
                  <TabsTrigger value="answer">Answer</TabsTrigger>
                  <TabsTrigger value="run">Run</TabsTrigger>
                </TabsList>

                <TabsContent value="results">
                  <Card>
                    <CardHeader>
                      <CardTitle>Retrieved chunks</CardTitle>
                      <CardDescription>
                        Everything the search considered, including candidates that lost. Scores are only comparable
                        within this one query.
                      </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-1.5">
                      {retrieval.results.map((r) => (
                        <RetrievedChunkCard key={r.chunkId} result={r} />
                      ))}
                      {retrieval.results.length === 0 && (
                        <p className="py-6 text-center text-[11px] text-muted-foreground">
                          Nothing was retrieved. Check the funnel above — a metadata filter or the similarity threshold
                          is the usual cause.
                        </p>
                      )}
                    </CardContent>
                  </Card>
                </TabsContent>

                <TabsContent value="context">
                  <Card>
                    <CardHeader>
                      <CardTitle>LLM context inspector</CardTitle>
                      <CardDescription>
                        The embedding chose the chunks. This text is what the model actually reads.
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      {retrieval.context && retrieval.context.blocks.length > 0 ? (
                        <ContextInspector context={retrieval.context} />
                      ) : (
                        <p className="py-6 text-center text-[11px] text-muted-foreground">
                          No chunk reached the context, so there is nothing to send to the model.
                        </p>
                      )}
                    </CardContent>
                  </Card>

                  <Card className="mt-4">
                    <CardHeader>
                      <CardTitle>Prompt template</CardTitle>
                      <CardDescription>
                        Retrieval decides which chunks reach the model; this decides what the model reads. Edits apply
                        to the next answer — no reindex, because nothing about the vectors changes.
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <ContextControls />
                    </CardContent>
                  </Card>
                </TabsContent>

                <TabsContent value="answer">
                  <Card>
                    <CardHeader>
                      <CardTitle>Answer</CardTitle>
                      {answer && (
                        <CardDescription>
                          {answer.llmProviderId} · {formatMs(answer.llmMs)}
                          {answer.isDeterministic && ' · deterministic, no reasoning performed'}
                        </CardDescription>
                      )}
                    </CardHeader>
                    <CardContent className="space-y-3">
                      {!answer ? (
                        <p className="py-6 text-center text-[11px] text-muted-foreground">
                          Use &ldquo;Retrieve + answer&rdquo; to generate an answer from this context.
                        </p>
                      ) : (() => {
                        const failed = answer.diagnostics.some((d) => d.code === 'answer.llm_failed');
                        return (
                          <>
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge variant={failed ? 'danger' : answer.abstained ? 'warn' : 'ok'}>
                                {failed ? 'failed' : answer.abstained ? 'abstained' : 'answered'}
                              </Badge>
                              {answer.notes.map((n) => (
                                <span key={n} className="text-[10px] text-muted-foreground">
                                  {n}
                                </span>
                              ))}
                            </div>
                            <p
                              className={
                                failed
                                  ? 'whitespace-pre-wrap rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs leading-relaxed'
                                  : 'whitespace-pre-wrap rounded-md border border-border bg-surface-2 p-3 text-xs leading-relaxed'
                              }
                            >
                              {answer.answer}
                            </p>
                            {failed && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Button
                                  size="xs"
                                  disabled={busy.any}
                                  onClick={() => void installAndUseLocalLLM(true)}
                                  className="gap-1"
                                >
                                  <HardDriveDownload className="h-3 w-3" />
                                  {localLLMReady
                                    ? 'Use local Qwen2.5-0.5B'
                                    : 'Install local model (Qwen2.5-0.5B · ~483 MB)'}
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
                              <div className="space-y-1">
                                <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                                  Citations
                                </div>
                                {answer.citations.map((c) => (
                                  <div
                                    key={`${c.citationLabel}-${c.chunkId}`}
                                    className="flex items-center gap-2 rounded border border-border px-2 py-1 text-[11px]"
                                  >
                                    <Badge variant="default">{c.citationLabel}</Badge>
                                    <span className="min-w-0 flex-1 truncate">
                                      {c.documentName}
                                      {c.page !== undefined && ` · page ${c.page}`}
                                      {c.section && ` · ${c.section}`}
                                    </span>
                                    {c.verified !== undefined && (
                                      <Badge variant={c.verified ? 'ok' : 'warn'}>
                                        {c.verified ? 'supported' : 'unverified'}
                                      </Badge>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </>
                        );
                      })()}
                    </CardContent>
                  </Card>
                </TabsContent>

                <TabsContent value="run">
                  <RetrievalSummaryCard run={retrieval} />
                </TabsContent>
              </Tabs>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
