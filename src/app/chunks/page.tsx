'use client';

import * as React from 'react';
import { Search } from 'lucide-react';
import { useExperiment } from '@/components/lab/experiment-context';
import { NeedsExperiment } from '@/components/lab/needs-experiment';
import { PageHeader } from '@/components/lab/page-header';
import { RunStatus } from '@/components/lab/run-status';
import { ChunkingControls } from '@/components/lab/chunking-controls';
import { ChunkCard } from '@/components/lab/chunk-card';
import { ChunkHistogram } from '@/components/lab/charts';
import { DiagnosticList } from '@/components/lab/diagnostics';
import { ProvenanceLegend } from '@/components/lab/provenance';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Stat, StatRow, KeyValue } from '@/components/ui/stat';
import { Badge } from '@/components/ui/badge';
import { InfoHint } from '@/components/ui/tooltip';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { discoverFields } from '@/core/metadata';
import { formatMs, formatNumber } from '@/lib/utils';

const PAGE_SIZE = 40;

export default function ChunkInspectorPage() {
  const { experiment, chunkSet, documents } = useExperiment();
  const [query, setQuery] = React.useState('');
  const [docFilter, setDocFilter] = React.useState('all');
  const [limit, setLimit] = React.useState(PAGE_SIZE);

  const chunks = chunkSet?.chunks ?? [];

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return chunks.filter((c) => {
      if (docFilter !== 'all' && c.documentId !== docFilter) return false;
      if (!q) return true;
      return (
        c.text.toLowerCase().includes(q) ||
        (c.metadata.section ?? '').toLowerCase().includes(q) ||
        (c.metadata.heading ?? '').toLowerCase().includes(q)
      );
    });
  }, [chunks, docFilter, query]);

  const fields = React.useMemo(() => (chunks.length > 0 ? discoverFields(chunks) : []), [chunks]);

  if (!experiment) {
    return (
      <>
        <PageHeader title="Chunk Inspector" />
        <NeedsExperiment requires="experiment" />
      </>
    );
  }

  const stats = chunkSet?.stats;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Chunk Inspector"
        description="Change a setting and watch the boundaries move. This is where most RAG quality is won or lost."
      />
      <RunStatus />

      <div className="grid gap-4 lg:grid-cols-[19rem_minmax(0,1fr)]">
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Chunking</CardTitle>
              <CardDescription>Changes re-chunk and invalidate the index automatically.</CardDescription>
            </CardHeader>
            <CardContent>
              <ChunkingControls />
            </CardContent>
          </Card>

          {fields.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-1.5">
                  Metadata coverage
                  <InfoHint>
                    A field present on only some chunks is a filtering hazard: a filter on it silently discards every
                    chunk that lacks it.
                  </InfoHint>
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-1">
                {fields.slice(0, 12).map((f) => (
                  <div key={f.field} className="space-y-0.5">
                    <KeyValue
                      k={f.field}
                      v={
                        <span className={f.coverage < 1 ? 'text-warn' : undefined}>
                          {Math.round(f.coverage * 100)}%
                        </span>
                      }
                    />
                    {f.values.length > 0 && f.values.length <= 6 && (
                      <div className="flex flex-wrap gap-1 pb-1">
                        {f.values.map((v) => (
                          <Badge key={v.value} variant="outline">
                            {v.value} · {v.count}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </CardContent>
            </Card>
          )}
        </div>

        <div className="min-w-0 space-y-4">
          {stats && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-1.5">
                  Statistics
                  <InfoHint>
                    Token counts are estimated with a character/word blend rather than a real BPE tokenizer — within
                    roughly ±12% on English prose. Character counts are exact.
                  </InfoHint>
                </CardTitle>
                <CardDescription>
                  {formatNumber(stats.total)} chunks produced in {formatMs(chunkSet?.durationMs ?? 0)}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <StatRow>
                  <Stat label="Total chunks" value={formatNumber(stats.total)} sub={`${formatNumber(stats.totalTokens)} est. tokens`} />
                  <Stat label="Average size" value={`~${Math.round(stats.avgTokens)}`} sub={`${Math.round(stats.avgCharacters)} characters`} />
                  <Stat label="Minimum" value={`~${stats.minTokens}`} sub={stats.underMin > 0 ? `${stats.underMin} below min` : 'none below min'} tone={stats.underMin > 0 ? 'warn' : 'default'} />
                  <Stat label="Maximum" value={`~${stats.maxTokens}`} sub={stats.overMax > 0 ? `${stats.overMax} over max` : 'none over max'} tone={stats.overMax > 0 ? 'warn' : 'default'} />
                </StatRow>
                <StatRow>
                  <Stat label="Median" value={`~${Math.round(stats.medianTokens)}`} sub="tokens" tone="muted" />
                  <Stat label="90th percentile" value={`~${Math.round(stats.p90Tokens)}`} sub="tokens" tone="muted" />
                  <Stat
                    label="Overlap"
                    value={`${Math.round(stats.overlapRatio * 100)}%`}
                    sub="of characters duplicated"
                    tone={stats.overlapRatio > 0.35 ? 'warn' : 'muted'}
                  />
                  <Stat
                    label="Missing section"
                    value={formatNumber(stats.withoutSection)}
                    sub={`${formatNumber(stats.withoutPage)} missing page`}
                    tone={stats.withoutSection > 0 ? 'warn' : 'muted'}
                  />
                </StatRow>
                <ChunkHistogram stats={stats} />
                <DiagnosticList diagnostics={chunkSet?.diagnostics ?? []} emptyLabel="Chunking raised no warnings." />
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle>Chunks</CardTitle>
                  <CardDescription>
                    {formatNumber(filtered.length)} shown of {formatNumber(chunks.length)}
                  </CardDescription>
                </div>
                <div className="flex items-center gap-2">
                  {documents.length > 1 && (
                    <Select value={docFilter} onValueChange={setDocFilter}>
                      <SelectTrigger className="h-7 w-40 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All documents</SelectItem>
                        {documents.map((d) => (
                          <SelectItem key={d.id} value={d.id} className="text-xs">
                            {d.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Search chunks"
                      className="h-7 w-44 pl-7 text-xs"
                    />
                  </div>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-1.5">
              <ProvenanceLegend className="pb-1" />
              {filtered.slice(0, limit).map((c) => (
                <ChunkCard key={c.id} chunk={c} highlight={query.trim() ? [query.trim()] : undefined} />
              ))}
              {filtered.length === 0 && (
                <p className="py-6 text-center text-[11px] text-muted-foreground">
                  {chunks.length === 0 ? 'No chunks yet — add a document.' : 'No chunk matches that search.'}
                </p>
              )}
              {filtered.length > limit && (
                <button
                  type="button"
                  onClick={() => setLimit((l) => l + PAGE_SIZE)}
                  className="w-full rounded-md border border-dashed border-border py-2 text-[11px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                >
                  Show {Math.min(PAGE_SIZE, filtered.length - limit)} more of {formatNumber(filtered.length - limit)} remaining
                </button>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
