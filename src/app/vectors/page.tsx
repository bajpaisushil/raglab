'use client';

import * as React from 'react';
import { ChevronRight, Database, Search } from 'lucide-react';
import type { VectorRecord } from '@/core/types';
import { useExperiment } from '@/components/lab/experiment-context';
import { NeedsExperiment } from '@/components/lab/needs-experiment';
import { PageHeader } from '@/components/lab/page-header';
import { RunStatus } from '@/components/lab/run-status';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { CodeBlock } from '@/components/ui/code-block';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Stat, StatRow, KeyValue } from '@/components/ui/stat';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { InfoHint } from '@/components/ui/tooltip';
import { cn, formatNumber } from '@/lib/utils';
import { useToast } from '@/components/ui/toast';

const PAGE_SIZE = 25;
/** Embedding values shown in the collapsed row. The full array is one click away. */
const PREVIEW_DIMS = 6;

/** L2 norm. The demo embedder claims normalised output; this is where you check. */
function norm(values: number[]): number {
  let sum = 0;
  for (const v of values) sum += v * v;
  return Math.sqrt(sum);
}

function nonZero(values: number[]): number {
  let n = 0;
  for (const v of values) if (v !== 0) n += 1;
  return n;
}

function preview(values: number[]): string {
  const head = values.slice(0, PREVIEW_DIMS).map((v) => v.toFixed(3));
  return `[${head.join(', ')}${values.length > PREVIEW_DIMS ? ', …' : ''}]`;
}

/**
 * The whole vector as one strip, one bar per dimension. For a hashed lexical
 * embedding this is the most informative view available: the vector is
 * overwhelmingly zero, and seeing that is what stops you reasoning about it as
 * though it were a dense semantic embedding.
 */
function VectorStrip({ values }: { values: number[] }) {
  const peak = React.useMemo(() => Math.max(...values.map(Math.abs), 1e-9), [values]);
  return (
    <svg
      viewBox={`0 0 ${values.length} 100`}
      preserveAspectRatio="none"
      className="h-9 w-full"
      role="img"
      aria-label={`${values.length}-dimensional vector, ${nonZero(values)} non-zero`}
    >
      {values.map((v, i) =>
        v === 0 ? null : (
          <rect
            key={i}
            x={i}
            y={v > 0 ? 50 - (Math.abs(v) / peak) * 50 : 50}
            width={1}
            height={Math.max((Math.abs(v) / peak) * 50, 1)}
            className={v > 0 ? 'fill-primary' : 'fill-accent'}
          />
        ),
      )}
      <line x1={0} y1={50} x2={values.length} y2={50} className="stroke-border" strokeWidth={0.5} />
    </svg>
  );
}

/** The expanded detail for one record: everything the store holds, nothing summarised. */
function RecordDetail({ record }: { record: VectorRecord }) {
  const [allDims, setAllDims] = React.useState(false);
  const values = record.values;

  return (
    <div className="space-y-3 border-l-2 border-primary/40 bg-surface/50 p-3">
      <VectorStrip values={values} />

      <div className="grid gap-x-6 sm:grid-cols-3">
        <KeyValue k="dimensions" v={formatNumber(values.length)} />
        <KeyValue k="L2 norm" v={norm(values).toFixed(6)} />
        <KeyValue k="non-zero" v={`${formatNumber(nonZero(values))} / ${formatNumber(values.length)}`} />
      </div>

      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">embedding</span>
          <Button variant="ghost" size="xs" onClick={() => setAllDims((o) => !o)}>
            {allDims ? 'Collapse' : `Show all ${values.length}`}
          </Button>
        </div>
        <CodeBlock label={allDims ? 'float[]' : `float[] · first 24 of ${values.length}`} maxHeight="14rem">
          {JSON.stringify(allDims ? values : values.slice(0, 24)).replace(/,/g, ', ')}
        </CodeBlock>
      </div>

      <div>
        <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          text chunk (the payload returned to the model)
        </div>
        {record.text ? (
          <p className="max-h-56 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-background p-2 text-[11px] leading-relaxed">
            {record.text}
          </p>
        ) : (
          <p className="rounded-md border border-warn/30 bg-warn/5 p-2 text-[11px] text-muted-foreground">
            No text stored on this record.
          </p>
        )}
      </div>

      <div>
        <div className="mb-1 flex items-center gap-1.5">
          <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            metadata as stored
          </span>
          <InfoHint>
            Flattened exactly as the store holds it — nested objects become dotted keys such as `custom.team`. This,
            not the chunk&apos;s in-memory metadata, is what a metadata filter matches against.
          </InfoHint>
        </div>
        <CodeBlock label="json" maxHeight="14rem">
          {JSON.stringify(record.metadata, null, 2)}
        </CodeBlock>
      </div>
    </div>
  );
}

function RecordRow({ record, index }: { record: VectorRecord; index: number }) {
  const [open, setOpen] = React.useState(false);
  const values = record.values;
  const name = String(record.metadata.documentName ?? record.metadata.source ?? '—');
  const page = record.metadata.page;
  const density = values.length > 0 ? nonZero(values) / values.length : 0;

  return (
    <>
      <TableRow className="cursor-pointer align-top" onClick={() => setOpen((o) => !o)}>
        <TableCell className="w-8 text-muted-foreground">
          <ChevronRight className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-90')} />
        </TableCell>
        <TableCell className="tabular text-muted-foreground">{index + 1}</TableCell>
        <TableCell className="font-mono text-[11px]">{record.id}</TableCell>
        <TableCell className="max-w-[9rem] truncate text-[11px]" title={name}>
          {name}
          {typeof page === 'number' && <span className="text-muted-foreground"> · p{page}</span>}
        </TableCell>
        <TableCell className="max-w-[24rem] text-[11px] leading-relaxed">
          <span className="line-clamp-2">{record.text ?? <span className="text-warn">no text stored</span>}</span>
        </TableCell>
        <TableCell className="font-mono text-[10px] text-muted-foreground">{preview(values)}</TableCell>
        <TableCell>
          <Badge variant={density < 0.25 ? 'warn' : 'ok'}>{(density * 100).toFixed(0)}%</Badge>
        </TableCell>
      </TableRow>
      {open && (
        <TableRow>
          <TableCell colSpan={7} className="p-0">
            <RecordDetail record={record} />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export default function VectorInspectorPage() {
  const { engine, experiment, catalog, buildIndex, busy } = useExperiment();
  const toast = useToast();
  const [records, setRecords] = React.useState<VectorRecord[] | null>(null);
  const [unsupported, setUnsupported] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [limit, setLimit] = React.useState(PAGE_SIZE);

  const vectorCount = experiment?.counts.vectors ?? 0;

  React.useEffect(() => {
    let cancelled = false;
    if (!engine || vectorCount === 0) {
      setRecords(null);
      return;
    }
    setLoading(true);
    engine
      .listVectors()
      .then((list) => {
        if (cancelled) return;
        setUnsupported(list === null);
        setRecords(list);
      })
      .catch(() => {
        if (!cancelled) setRecords(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // Re-read whenever the namespace is rebuilt: the vector count changes on
    // every reindex, which is precisely when this view goes stale.
  }, [engine, vectorCount]);

  const filtered = React.useMemo(() => {
    if (!records) return [];
    const q = query.trim().toLowerCase();
    if (!q) return records;
    return records.filter(
      (r) =>
        r.id.toLowerCase().includes(q) ||
        (r.text ?? '').toLowerCase().includes(q) ||
        JSON.stringify(r.metadata).toLowerCase().includes(q),
    );
  }, [query, records]);

  const downloadJson = React.useCallback(() => {
    if (!records) return;
    const blob = new Blob([JSON.stringify(records, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${experiment?.id ?? 'raglab'}-vectors.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success('Vectors exported', `${records.length} records written to ${a.download}.`);
  }, [experiment?.id, records, toast]);

  if (!experiment) {
    return (
      <>
        <PageHeader title="Vector Inspector" />
        <NeedsExperiment requires="experiment" />
      </>
    );
  }

  const dims = records?.[0]?.values.length ?? 0;
  const avgDensity =
    records && records.length > 0 && dims > 0
      ? records.reduce((acc, r) => acc + nonZero(r.values) / r.values.length, 0) / records.length
      : 0;
  const embeddingId = experiment.config.providers.embedding;
  const embedder = catalog?.embeddings.find((p) => p.id === embeddingId);
  const storeId = experiment.config.providers.vectorStore;
  const chunking = experiment.config.chunking;
  const unitLabel = chunking.unit === 'tokens' ? 'tok' : 'ch';
  // The index carries a fingerprint of the config that built it, so this is a
  // comparison rather than a guess about whether the view has gone stale.
  const stale = Boolean(engine && !engine.isIndexed);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Vector Inspector"
        description="Every record in the index, as the store holds it: id, source document, text chunk, embedding and metadata."
      />
      <RunStatus />

      <Card>
        <CardHeader className="pb-3">
          <CardTitle>Namespace {experiment.id}</CardTitle>
          <CardDescription>
            Not SQL and not NoSQL — an in-process JavaScript Map, one namespace per experiment, held in this tab&apos;s
            RAM. It is dropped and rebuilt in full on every reindex, and nothing is persisted to disk.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <StatRow>
            <Stat label="records" value={formatNumber(vectorCount)} />
            <Stat label="dimensions" value={dims > 0 ? formatNumber(dims) : '—'} />
            <Stat
              label="avg non-zero"
              value={records && records.length > 0 ? `${(avgDensity * 100).toFixed(1)}%` : '—'}
              tone={avgDensity > 0 && avgDensity < 0.25 ? 'warn' : 'default'}
              sub="per vector"
            />
            <Stat label="store" value={storeId} sub={embeddingId} />
          </StatRow>
          <div className="rounded-md border border-border bg-surface p-2">
            <div className="mb-1 flex items-center gap-1.5">
              <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                configuration behind these vectors
              </span>
              {stale && <Badge variant="warn">stale</Badge>}
            </div>
            <div className="grid gap-x-6 sm:grid-cols-2">
              <KeyValue k="strategy" v={chunking.strategy} />
              <KeyValue k="chunk size" v={`${chunking.chunkSize} ${unitLabel}`} />
              <KeyValue k="overlap" v={`${chunking.chunkOverlap} ${unitLabel}`} />
              <KeyValue k="embedder" v={embeddingId} />
            </div>
            {stale && (
              <p className="mt-1.5 text-[10px] leading-relaxed text-warn">
                The configuration has changed since this index was built, so these vectors were produced by the
                previous settings. Re-index, or run any query, to rebuild them.
              </p>
            )}
          </div>
          {embedder && (
            <p className="rounded-md border border-border bg-surface p-2 text-[11px] leading-relaxed text-muted-foreground">
              <span className="font-medium text-foreground">{embedder.label}</span> — {embedder.notes}
            </p>
          )}
        </CardContent>
      </Card>

      {vectorCount === 0 ? (
        <Card>
          <EmptyState
            icon={<Database className="h-7 w-7" />}
            title="Nothing indexed yet"
            description="Chunks are embedded and written to the store when you build the index, or automatically on your first query. No API key is needed — the default embedder runs locally."
            action={
              <Button onClick={() => void buildIndex()} disabled={busy.any || experiment.counts.chunks === 0}>
                Build index now
              </Button>
            }
          />
        </Card>
      ) : unsupported ? (
        <Card>
          <EmptyState
            icon={<Database className="h-7 w-7" />}
            title={`${storeId} cannot be listed`}
            description="A remote index is queried, not enumerated. Switch the vector store to in-memory to inspect records directly, or use the Retrieval page to see what a query returns."
          />
        </Card>
      ) : (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[12rem] flex-1">
                <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter by id, text or metadata…"
                  className="pl-7"
                />
              </div>
              <span className="tabular shrink-0 text-xs text-muted-foreground">
                {formatNumber(filtered.length)} of {formatNumber(records?.length ?? 0)}
              </span>
              <Button variant="outline" size="sm" onClick={downloadJson} disabled={!records}>
                Export JSON
              </Button>
            </div>
            <CardDescription>Click any row to expand the full embedding, text chunk and stored metadata.</CardDescription>
          </CardHeader>
          <CardContent>
            {loading && <p className="pb-2 text-xs text-muted-foreground">Reading namespace…</p>}
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8" />
                    <TableHead className="w-10">#</TableHead>
                    <TableHead>id</TableHead>
                    <TableHead>document</TableHead>
                    <TableHead>text chunk</TableHead>
                    <TableHead>embedding</TableHead>
                    <TableHead>non-zero</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.slice(0, limit).map((r, i) => (
                    <RecordRow key={r.id} record={r} index={i} />
                  ))}
                </TableBody>
              </Table>
            </div>
            {filtered.length > limit && (
              <Button variant="outline" className="mt-3 w-full" onClick={() => setLimit((l) => l + PAGE_SIZE)}>
                Show {Math.min(PAGE_SIZE, filtered.length - limit)} more
              </Button>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
