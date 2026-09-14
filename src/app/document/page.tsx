'use client';

import * as React from 'react';
import { ChevronRight, FileText, Hash, List, Quote, Table2, Type } from 'lucide-react';
import type { DocumentBlock, DocumentBlockType, DocumentSection, ParsedDocument } from '@/core/types';
import { useExperiment } from '@/components/lab/experiment-context';
import { NeedsExperiment } from '@/components/lab/needs-experiment';
import { PageHeader } from '@/components/lab/page-header';
import { RunStatus } from '@/components/lab/run-status';
import { DiagnosticList } from '@/components/lab/diagnostics';
import { ProvenanceBadge, ProvenanceLegend, ConfidenceTag } from '@/components/lab/provenance';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { Stat, StatRow, KeyValue } from '@/components/ui/stat';
import { CodeBlock } from '@/components/ui/code-block';
import { JsonView } from '@/components/ui/json-view';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { InfoHint } from '@/components/ui/tooltip';
import { formatMs, formatNumber } from '@/lib/utils';

const BLOCK_ICONS: Record<DocumentBlockType, React.ElementType> = {
  title: Type,
  heading: Hash,
  paragraph: FileText,
  list: List,
  table: Table2,
  code: FileText,
  quote: Quote,
  unknown: FileText,
};

function SectionTree({ sections, depth = 0 }: { sections: DocumentSection[]; depth?: number }) {
  if (sections.length === 0) return null;
  return (
    <ul className="space-y-0.5">
      {sections.map((s) => (
        <li key={s.id}>
          <div
            className="flex items-start gap-1.5 rounded px-1 py-0.5 hover:bg-surface-2"
            style={{ paddingLeft: depth * 14 + 4 }}
          >
            <ChevronRight className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground/50" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="truncate text-[11px] font-medium">{s.title}</span>
                <span className="tabular text-[10px] text-muted-foreground">
                  L{s.level} · {s.blockIds.length} block{s.blockIds.length === 1 ? '' : 's'}
                  {s.page !== undefined && ` · p.${s.page}`}
                </span>
                <ConfidenceTag value={s.confidence} />
              </div>
            </div>
          </div>
          <SectionTree sections={s.children} depth={depth + 1} />
        </li>
      ))}
    </ul>
  );
}

function BlockRow({ block }: { block: DocumentBlock }) {
  const Icon = BLOCK_ICONS[block.type] ?? FileText;
  return (
    <div className="flex gap-2 border-b border-border/60 py-1.5 last:border-0">
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{block.type}</Badge>
          {block.level !== undefined && <span className="text-[10px] text-muted-foreground">level {block.level}</span>}
          {block.page !== undefined && <span className="text-[10px] text-muted-foreground">page {block.page}</span>}
          <span className="tabular text-[10px] text-muted-foreground/70">
            [{block.charStart}–{block.charEnd}]
          </span>
          <ProvenanceBadge kind={block.provenance.kind} />
          {block.provenance.kind === 'inferred' && (
            <ConfidenceTag value={block.provenance.confidence} detector={block.provenance.detector} />
          )}
        </div>
        <p className="line-clamp-3 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-muted-foreground">
          {block.text}
        </p>
      </div>
    </div>
  );
}

function DocumentView({ doc }: { doc: ParsedDocument }) {
  const [typeFilter, setTypeFilter] = React.useState<string>('all');
  const blocks = typeFilter === 'all' ? doc.blocks : doc.blocks.filter((b) => b.type === typeFilter);
  const types = [...new Set(doc.blocks.map((b) => b.type))];

  return (
    <div className="space-y-4">
      <StatRow>
        <Stat label="Pages" value={formatNumber(doc.stats.pages)} sub={doc.format.toUpperCase()} />
        <Stat label="Blocks" value={formatNumber(doc.stats.blocks)} sub={`${types.length} distinct types`} />
        <Stat label="Sections" value={formatNumber(doc.stats.sections)} sub={`depth ${doc.inferred.maxHeadingDepth}`} />
        <Stat
          label="Characters"
          value={formatNumber(doc.stats.characters)}
          sub={`~${formatNumber(doc.stats.estimatedTokens)} tokens`}
        />
      </StatRow>

      {!doc.extracted.hasEmbeddedText && (
        <div className="rounded-md border border-warn/40 bg-warn/5 px-3 py-2 text-[11px] leading-relaxed">
          This file contains little or no extractable text. It is most likely a scanned or image-only document. RAGLab
          does not perform OCR, so chunking and retrieval will have almost nothing to work with.
        </div>
      )}

      <Tabs defaultValue="structure">
        <TabsList>
          <TabsTrigger value="structure">Structure</TabsTrigger>
          <TabsTrigger value="blocks">Blocks ({doc.blocks.length})</TabsTrigger>
          <TabsTrigger value="facts">Extracted vs inferred</TabsTrigger>
          <TabsTrigger value="text">Raw text</TabsTrigger>
        </TabsList>

        <TabsContent value="structure">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-1.5">
                Inferred section tree
                <InfoHint>
                  Section structure is a guess. Markdown and DOCX carry real heading markup, so confidence is high. PDF
                  and plain text have none — the tree there is reconstructed from line length, numbering and casing, and
                  is often wrong.
                </InfoHint>
              </CardTitle>
              <CardDescription>
                Structure confidence for this document: <ConfidenceTag value={doc.inferred.structureConfidence} />
              </CardDescription>
            </CardHeader>
            <CardContent>
              {doc.sections.length > 0 ? (
                <SectionTree sections={doc.sections} />
              ) : (
                <p className="text-[11px] text-muted-foreground">No sections were detected in this document.</p>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="blocks">
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle>Parsed blocks</CardTitle>
                  <CardDescription>
                    Offsets are exact positions in the normalised document text, so every chunk can be traced back here.
                  </CardDescription>
                </div>
                <Select value={typeFilter} onValueChange={setTypeFilter}>
                  <SelectTrigger className="h-7 w-36 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All types</SelectItem>
                    {types.map((t) => (
                      <SelectItem key={t} value={t}>
                        {t}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </CardHeader>
            <CardContent>
              <ProvenanceLegend className="mb-2 border-b border-border pb-2" />
              <div className="scrollbar-thin max-h-[32rem] overflow-y-auto">
                {blocks.map((b) => (
                  <BlockRow key={b.id} block={b} />
                ))}
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="facts">
          <div className="grid gap-3 lg:grid-cols-3">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-1.5">
                  <ProvenanceBadge kind="extracted" /> Directly extracted
                </CardTitle>
                <CardDescription>Read out of the file itself.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-0.5">
                <KeyValue k="pages" v={doc.extracted.pageCount ?? '—'} />
                <KeyValue k="characters" v={formatNumber(doc.extracted.characters)} />
                <KeyValue k="words" v={formatNumber(doc.extracted.words)} />
                <KeyValue k="embedded text" v={doc.extracted.hasEmbeddedText ? 'yes' : 'no'} />
                <KeyValue k="file title" v={doc.extracted.fileTitle ?? '—'} />
                <KeyValue k="author" v={doc.extracted.author ?? '—'} />
                <KeyValue k="producer" v={doc.extracted.producer ?? '—'} />
                <KeyValue k="created" v={doc.extracted.creationDate ?? '—'} />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-1.5">
                  <ProvenanceBadge kind="inferred" /> Inferred structure
                </CardTitle>
                <CardDescription>Heuristic. May be wrong.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-1">
                {doc.inferred.title && (
                  <div className="space-y-0.5 border-b border-border/60 pb-1">
                    <KeyValue k="title" v={doc.inferred.title.value} />
                    <div className="flex justify-end">
                      <ConfidenceTag
                        value={doc.inferred.title.provenance.confidence}
                        detector={doc.inferred.title.provenance.detector}
                      />
                    </div>
                  </div>
                )}
                {doc.inferred.documentType && (
                  <div className="space-y-0.5 border-b border-border/60 pb-1">
                    <KeyValue k="document type" v={doc.inferred.documentType.value} />
                    <div className="flex justify-end">
                      <ConfidenceTag
                        value={doc.inferred.documentType.provenance.confidence}
                        detector={doc.inferred.documentType.provenance.detector}
                      />
                    </div>
                  </div>
                )}
                {doc.inferred.language && (
                  <div className="space-y-0.5 border-b border-border/60 pb-1">
                    <KeyValue k="language" v={doc.inferred.language.value} />
                    <div className="flex justify-end">
                      <ConfidenceTag
                        value={doc.inferred.language.provenance.confidence}
                        detector={doc.inferred.language.provenance.detector}
                      />
                    </div>
                  </div>
                )}
                <KeyValue k="headings" v={doc.inferred.headingCount} />
                <KeyValue k="max depth" v={doc.inferred.maxHeadingDepth} />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-1.5">
                  <ProvenanceBadge kind="assigned" /> Application-defined
                </CardTitle>
                <CardDescription>Supplied by you. Says nothing about the contents.</CardDescription>
              </CardHeader>
              <CardContent>
                {Object.keys(doc.assigned).length > 0 ? (
                  <JsonView data={doc.assigned} defaultOpenDepth={2} maxHeight="14rem" />
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    No application metadata assigned. Add it on the upload panel to enable metadata filtering.
                  </p>
                )}
              </CardContent>
            </Card>
          </div>

          <Card className="mt-3">
            <CardHeader>
              <CardTitle>Parser</CardTitle>
              <CardDescription>
                {doc.parser.label} · parsed in {formatMs(doc.parseDurationMs)}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              {doc.parser.notes.length > 0 && (
                <ul className="space-y-0.5">
                  {doc.parser.notes.map((n) => (
                    <li key={n} className="text-[11px] leading-relaxed text-muted-foreground">
                      · {n}
                    </li>
                  ))}
                </ul>
              )}
              <DiagnosticList diagnostics={doc.diagnostics} emptyLabel="Parsing raised no warnings." />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="text">
          <Card>
            <CardHeader>
              <CardTitle>Normalised document text</CardTitle>
              <CardDescription>
                Every block and chunk offset in RAGLab indexes into exactly this string.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <CodeBlock label={`${formatNumber(doc.text.length)} characters`} maxHeight="36rem">
                {doc.text}
              </CodeBlock>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}

export default function DocumentInspectorPage() {
  const { documents } = useExperiment();
  const [activeId, setActiveId] = React.useState<string | null>(null);

  const doc = documents.find((d) => d.id === activeId) ?? documents[0];

  if (documents.length === 0) {
    return (
      <>
        <PageHeader title="Document Inspector" />
        <NeedsExperiment requires="experiment" />
      </>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Document Inspector"
        description="What the parser actually produced, and how much of it is a guess."
        actions={
          documents.length > 1 ? (
            <Select value={doc.id} onValueChange={setActiveId}>
              <SelectTrigger className="h-8 w-56 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {documents.map((d) => (
                  <SelectItem key={d.id} value={d.id} className="text-xs">
                    {d.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : undefined
        }
      />
      <RunStatus />
      <DocumentView doc={doc} />
    </div>
  );
}
