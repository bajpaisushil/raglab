'use client';

import * as React from 'react';
import { AlertTriangle, ArrowDown, ArrowUp, Minus, ShieldAlert } from 'lucide-react';
import type { AssembledContext, RetrievalRun, RetrievedChunk } from '@/core/types';
import { DiagnosticList } from './diagnostics';
import { Badge } from '@/components/ui/badge';
import { Meter } from '@/components/ui/progress';
import { CodeBlock } from '@/components/ui/code-block';
import { JsonView } from '@/components/ui/json-view';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { InfoHint, Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { KeyValue } from '@/components/ui/stat';
import { formatMs, formatNumber, cn } from '@/lib/utils';

/**
 * The funnel. Counts are rendered as proportional bars rather than a chart
 * library, because the story is "how much was thrown away at each step" and a
 * labelled bar says that more directly than a plot would.
 */
export function RetrievalFunnel({ run }: { run: RetrievalRun }) {
  const max = Math.max(...run.funnel.stages.map((s) => s.count), 1);
  return (
    <div className="space-y-1.5">
      {run.funnel.stages.map((stage, i) => {
        const prev = i > 0 ? run.funnel.stages[i - 1].count : stage.count;
        const dropped = Math.max(0, prev - stage.count);
        const dropPct = prev > 0 ? dropped / prev : 0;
        return (
          <div key={stage.id} className={cn('space-y-0.5', !stage.applied && 'opacity-50')}>
            <div className="flex items-baseline justify-between gap-2 text-[11px]">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-medium">{stage.label}</span>
                {!stage.applied && <Badge variant="outline">off</Badge>}
                {stage.detail && (
                  <span className="truncate font-mono text-[10px] text-muted-foreground">{stage.detail}</span>
                )}
              </span>
              <span className="tabular shrink-0">
                {formatNumber(stage.count)}
                {dropped > 0 && (
                  <span className={cn('ml-1.5 text-[10px]', dropPct > 0.9 ? 'text-warn' : 'text-muted-foreground')}>
                    −{formatNumber(dropped)}
                  </span>
                )}
              </span>
            </div>
            <Meter
              value={stage.count}
              max={max}
              barClassName={
                stage.id === 'context' ? 'bg-ok' : dropPct > 0.9 ? 'bg-warn' : undefined
              }
            />
          </div>
        );
      })}
    </div>
  );
}

function RankDelta({ result }: { result: RetrievedChunk }) {
  if (result.rankBeforeRerank === undefined) return null;
  const delta = result.rankBeforeRerank - result.rank;
  if (delta === 0) {
    return (
      <span className="flex items-center gap-0.5 text-[10px] text-muted-foreground">
        <Minus className="h-2.5 w-2.5" />
        held
      </span>
    );
  }
  const up = delta > 0;
  return (
    <span className={cn('flex items-center gap-0.5 text-[10px]', up ? 'text-ok' : 'text-warn')}>
      {up ? <ArrowUp className="h-2.5 w-2.5" /> : <ArrowDown className="h-2.5 w-2.5" />}
      {Math.abs(delta)} from #{result.rankBeforeRerank}
    </span>
  );
}

export function RetrievedChunkCard({ result }: { result: RetrievedChunk }) {
  const [open, setOpen] = React.useState(false);
  const highSeverity = result.injectionFindings.some((f) => f.severity !== 'info');

  return (
    <div
      className={cn(
        'rounded-lg border bg-card transition-colors',
        result.includedInContext ? 'border-ok/40' : 'border-border',
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left"
      >
        <span className="tabular shrink-0 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] font-medium">
          #{result.rank}
        </span>
        <span className="tabular shrink-0 text-[11px] font-medium">{result.finalScore.toFixed(3)}</span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
          {result.metadata.section ?? result.metadata.heading ?? result.metadata.documentName}
          {result.metadata.page !== undefined && ` · p.${result.metadata.page}`}
        </span>
        <RankDelta result={result} />
        {highSeverity && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="flex items-center">
                <Badge variant="danger">
                  <ShieldAlert className="h-2.5 w-2.5" />
                  injection
                </Badge>
              </span>
            </TooltipTrigger>
            <TooltipContent>
              This chunk contains text that reads as an instruction to the model rather than a statement of fact.
              RAGLab flags it and still shows it — detection is pattern-based and both over- and under-inclusive.
            </TooltipContent>
          </Tooltip>
        )}
        <Badge variant={result.includedInContext ? 'ok' : 'outline'}>
          {result.includedInContext ? 'in context' : 'excluded'}
        </Badge>
      </button>

      {!result.includedInContext && result.exclusionReason && (
        <p className="px-3 pb-2 text-[10px] text-muted-foreground">Excluded: {result.exclusionReason}</p>
      )}

      {open && (
        <div className="space-y-2 border-t border-border px-3 py-2.5">
          <div className="grid gap-x-4 gap-y-0.5 sm:grid-cols-2">
            {result.vectorScore !== undefined && (
              <KeyValue k="vector similarity" v={result.vectorScore.toFixed(4)} />
            )}
            {result.keywordScore !== undefined && <KeyValue k="BM25 score" v={result.keywordScore.toFixed(4)} />}
            <KeyValue k="fused score" v={result.fusedScore.toFixed(4)} />
            {result.rerankScore !== undefined && <KeyValue k="rerank score" v={result.rerankScore.toFixed(4)} />}
            <KeyValue k="document" v={result.metadata.documentName} />
            {result.metadata.section && <KeyValue k="section" v={result.metadata.section} />}
            {result.metadata.department && <KeyValue k="department" v={result.metadata.department} />}
            {result.metadata.accessLevel && <KeyValue k="accessLevel" v={result.metadata.accessLevel} />}
          </div>

          {result.rerankRationale && (
            <p className="rounded border border-border bg-surface-2 px-2 py-1 text-[10px] leading-relaxed text-muted-foreground">
              Reranker: {result.rerankRationale}
            </p>
          )}

          {result.injectionFindings.length > 0 && (
            <div className="space-y-1 rounded-md border border-destructive/30 bg-destructive/5 p-2">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-destructive">
                <AlertTriangle className="h-3 w-3" />
                Possible prompt injection detected
              </div>
              {result.injectionFindings.map((f, i) => (
                <div key={i} className="space-y-0.5">
                  <p className="text-[10px] leading-relaxed">{f.explanation}</p>
                  <code className="block truncate rounded bg-surface-2 px-1 py-0.5 font-mono text-[10px]">
                    {f.excerpt}
                  </code>
                </div>
              ))}
              <p className="text-[10px] leading-relaxed text-muted-foreground">
                This is pattern matching. A document that legitimately discusses prompt injection will be flagged too.
                RAGLab warns rather than removing content, and the system prompt instructs the model to treat context as
                data.
              </p>
            </div>
          )}

          <CodeBlock label="chunk text sent to the model" maxHeight="16rem" highlight={result.matchedTerms}>
            {result.text}
          </CodeBlock>
        </div>
      )}
    </div>
  );
}

/** The LLM context inspector: exactly what the model receives, verbatim. */
export function ContextInspector({ context }: { context: AssembledContext }) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <Badge variant={context.truncated ? 'warn' : 'ok'}>
          {context.blocks.length} block{context.blocks.length === 1 ? '' : 's'}
        </Badge>
        <span className="tabular">~{formatNumber(context.estimatedTokens)} tokens</span>
        {context.truncated && (
          <span className="text-warn">
            truncated — {context.droppedChunkIds.length} chunk
            {context.droppedChunkIds.length === 1 ? '' : 's'} dropped to fit the budget
          </span>
        )}
      </div>

      <Tabs defaultValue="prompt">
        <TabsList>
          <TabsTrigger value="prompt">Rendered prompt</TabsTrigger>
          <TabsTrigger value="blocks">Blocks</TabsTrigger>
        </TabsList>

        <TabsContent value="prompt">
          <CodeBlock label="exactly what is sent to the model" maxHeight="32rem">
            {context.renderedPrompt}
          </CodeBlock>
          <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">
            The embedding was only the lookup key — it chose which chunks to fetch. What the model actually reads is the
            chunk <em>text</em> above. A chunk that embeds well but reads badly will still produce a bad answer.
          </p>
        </TabsContent>

        <TabsContent value="blocks">
          <div className="space-y-2">
            {context.blocks.map((b) => (
              <div key={b.chunkId} className="rounded-md border border-border">
                <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface-2 px-2 py-1">
                  <Badge variant="default">{b.citationLabel}</Badge>
                  {b.header.map((h) => (
                    <span key={h} className="font-mono text-[10px] text-muted-foreground">
                      {h}
                    </span>
                  ))}
                  <span className="tabular ml-auto text-[10px] text-muted-foreground">
                    ~{formatNumber(b.estimatedTokens)} tokens
                  </span>
                </div>
                <p className="whitespace-pre-wrap px-2 py-1.5 font-mono text-[11px] leading-relaxed">{b.text}</p>
              </div>
            ))}
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

export function RetrievalTimings({ run }: { run: RetrievalRun }) {
  const rows: [string, number][] = [
    ['query embedding', run.timings.embedMs],
    ['metadata filter', run.timings.filterMs],
    ['vector / keyword search', run.timings.searchMs],
    ['reranking', run.timings.rerankMs],
    ['context assembly', run.timings.contextMs],
  ];
  return (
    <div className="space-y-0.5">
      {rows.map(([label, ms]) => (
        <KeyValue key={label} k={label} v={formatMs(ms)} />
      ))}
      <div className="border-t border-border pt-0.5">
        <KeyValue k="total" v={formatMs(run.timings.totalMs)} />
      </div>
    </div>
  );
}

export function QueryEmbeddingCard({ run }: { run: RetrievalRun }) {
  if (run.queryVectorPreview === null) {
    return (
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        Keyword mode does not embed the query — BM25 matches terms directly, so there is no vector for this run.
      </p>
    );
  }
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2 text-[11px]">
        <Badge variant="ok">generated</Badge>
        <span className="tabular text-muted-foreground">
          {run.queryVectorDimensions} dimensions · {run.embeddingProviderId}
        </span>
      </div>
      <CodeBlock label="first 16 dimensions" copyable={false} maxHeight="6rem">
        {`[${run.queryVectorPreview.map((v) => v.toFixed(4)).join(', ')}, …]`}
      </CodeBlock>
      <p className="text-[10px] leading-relaxed text-muted-foreground">
        Only a preview is kept. The full vector is used for the search and then discarded — storing it on every run
        would bloat every payload for no diagnostic value.
      </p>
    </div>
  );
}

export function RetrievalSummaryCard({ run }: { run: RetrievalRun }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          Run details
          <InfoHint>
            A snapshot of the configuration that actually produced these results, so the inspector never shows numbers
            from a configuration you have since changed.
          </InfoHint>
        </CardTitle>
        <CardDescription>{new Date(run.ranAt).toLocaleTimeString()}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <JsonView
          data={{
            query: run.query,
            mode: run.config.mode,
            topK: run.config.topK,
            similarityThreshold: run.config.similarityThreshold,
            metadataFilterEnabled: run.config.metadataFilterEnabled,
            rerankEnabled: run.config.rerankEnabled,
            embedding: run.embeddingProviderId,
            vectorStore: run.vectorStoreId,
            reranker: run.rerankerId,
          }}
          defaultOpenDepth={2}
          maxHeight="14rem"
        />
        <DiagnosticList diagnostics={run.diagnostics} emptyLabel="This run raised no warnings." />
      </CardContent>
    </Card>
  );
}
