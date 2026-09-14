'use client';

import * as React from 'react';
import { Check, Pencil, X } from 'lucide-react';
import type { Chunk, ChunkMetadata } from '@/core/types';
import { useExperiment } from './experiment-context';
import { ProvenanceBadge } from './provenance';
import { DiagnosticList } from './diagnostics';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { CodeBlock } from '@/components/ui/code-block';
import { KeyValue } from '@/components/ui/stat';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { JsonView } from '@/components/ui/json-view';
import { formatNumber, cn } from '@/lib/utils';

const EDITABLE: (keyof ChunkMetadata)[] = [
  'section',
  'subsection',
  'heading',
  'documentType',
  'language',
  'version',
  'tenantId',
  'department',
  'accessLevel',
  'source',
];

function MetadataEditor({ chunk, onDone }: { chunk: Chunk; onDone: () => void }) {
  const { setMetadataOverride } = useExperiment();
  const [draft, setDraft] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(EDITABLE.map((k) => [k, (chunk.metadata[k] as string | undefined) ?? ''])),
  );
  const [custom, setCustom] = React.useState<{ key: string; value: string }[]>(() =>
    Object.entries(chunk.metadata.custom ?? {}).map(([key, value]) => ({ key, value })),
  );

  const save = () => {
    const patch: Partial<ChunkMetadata> = {};
    EDITABLE.forEach((k) => {
      const v = draft[k]?.trim();
      if (v !== ((chunk.metadata[k] as string | undefined) ?? '')) {
        // An emptied field clears the value rather than storing an empty string,
        // which real vector stores would treat as "present but blank".
        (patch as Record<string, unknown>)[k] = v ? v : undefined;
      }
    });
    const customMap = Object.fromEntries(
      custom.filter((c) => c.key.trim() && c.value.trim()).map((c) => [c.key.trim(), c.value.trim()]),
    );
    if (JSON.stringify(customMap) !== JSON.stringify(chunk.metadata.custom ?? {})) {
      patch.custom = customMap;
    }
    setMetadataOverride(chunk.id, patch);
    onDone();
  };

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2">
        {EDITABLE.map((k) => (
          <div key={k} className="space-y-1">
            <Label htmlFor={`${chunk.id}-${k}`}>{k}</Label>
            <Input
              id={`${chunk.id}-${k}`}
              value={draft[k] ?? ''}
              onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))}
              className="h-6 font-mono text-[11px]"
            />
          </div>
        ))}
      </div>

      <div className="space-y-1.5">
        <Label>Custom fields</Label>
        {custom.map((c, i) => (
          <div key={i} className="flex items-center gap-1.5">
            <Input
              value={c.key}
              placeholder="key"
              onChange={(e) =>
                setCustom((list) => list.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))
              }
              className="h-6 font-mono text-[11px]"
            />
            <span className="text-muted-foreground">=</span>
            <Input
              value={c.value}
              placeholder="value"
              onChange={(e) =>
                setCustom((list) => list.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))
              }
              className="h-6 font-mono text-[11px]"
            />
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Remove field"
              onClick={() => setCustom((list) => list.filter((_, j) => j !== i))}
            >
              <X className="h-3 w-3" />
            </Button>
          </div>
        ))}
        <Button variant="outline" size="xs" onClick={() => setCustom((l) => [...l, { key: '', value: '' }])}>
          Add field
        </Button>
      </div>

      <div className="flex items-center gap-2 border-t border-border pt-2">
        <Button size="xs" onClick={save} className="gap-1">
          <Check className="h-3 w-3" />
          Apply
        </Button>
        <Button size="xs" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <span className="text-[10px] text-muted-foreground">
          Edited fields become <span className="text-accent">assigned</span> and the index is marked stale.
        </span>
      </div>
    </div>
  );
}

export function ChunkCard({
  chunk,
  highlight,
  defaultOpen = false,
}: {
  chunk: Chunk;
  highlight?: string[];
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = React.useState(defaultOpen);
  const [editing, setEditing] = React.useState(false);
  const m = chunk.metadata;

  const populated = (Object.keys(m) as (keyof ChunkMetadata)[]).filter(
    (k) => m[k] !== undefined && k !== 'custom' && k !== 'sectionPath',
  );

  return (
    <div className="rounded-lg border border-border bg-card">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left"
      >
        <span className="tabular shrink-0 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] font-medium">
          #{chunk.index}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
          {m.section ?? m.heading ?? m.documentName}
          {m.subsection && ` › ${m.subsection}`}
        </span>
        <span className="tabular flex shrink-0 items-center gap-2 text-[10px] text-muted-foreground">
          {m.page !== undefined && <span>p.{m.page}{m.pageEnd !== undefined && m.pageEnd !== m.page ? `–${m.pageEnd}` : ''}</span>}
          <span>{formatNumber(chunk.characters)} ch</span>
          <span>~{formatNumber(chunk.estimatedTokens)} tok</span>
        </span>
        {chunk.diagnostics.length > 0 && <Badge variant="warn">{chunk.diagnostics.length}</Badge>}
      </button>

      {open && (
        <div className="space-y-2 border-t border-border px-3 py-2.5">
          <Tabs defaultValue="text">
            <div className="flex items-center justify-between gap-2">
              <TabsList>
                <TabsTrigger value="text">Text</TabsTrigger>
                <TabsTrigger value="metadata">Metadata</TabsTrigger>
                <TabsTrigger value="raw">Raw</TabsTrigger>
              </TabsList>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setEditing((e) => !e)}
                className="gap-1"
              >
                <Pencil className="h-3 w-3" />
                {editing ? 'Stop editing' : 'Edit metadata'}
              </Button>
            </div>

            <TabsContent value="text">
              <CodeBlock
                label={`characters ${chunk.charStart}–${chunk.charEnd}`}
                maxHeight="18rem"
                highlight={highlight}
              >
                {chunk.text}
              </CodeBlock>
              {(chunk.overlapPrevChars > 0 || chunk.overlapNextChars > 0) && (
                <p className="mt-1 text-[10px] text-muted-foreground">
                  Overlap: {chunk.overlapPrevChars} characters shared with the previous chunk,{' '}
                  {chunk.overlapNextChars} with the next.
                </p>
              )}
              <DiagnosticList diagnostics={chunk.diagnostics} emptyLabel="" className="mt-1" />
            </TabsContent>

            <TabsContent value="metadata">
              {editing ? (
                <MetadataEditor chunk={chunk} onDone={() => setEditing(false)} />
              ) : (
                <div className="space-y-0.5">
                  {populated.map((k) => (
                    <div key={k} className="flex items-center gap-2">
                      <ProvenanceBadge kind={chunk.metadataProvenance[k] ?? 'inferred'} />
                      <span className="min-w-0 flex-1">
                        <KeyValue k={k} v={String(m[k])} />
                      </span>
                    </div>
                  ))}
                  {m.sectionPath && m.sectionPath.length > 0 && (
                    <div className="flex items-center gap-2">
                      <ProvenanceBadge kind="inferred" />
                      <span className="min-w-0 flex-1">
                        <KeyValue k="sectionPath" v={m.sectionPath.join(' › ')} />
                      </span>
                    </div>
                  )}
                  {m.custom &&
                    Object.entries(m.custom).map(([k, v]) => (
                      <div key={k} className="flex items-center gap-2">
                        <ProvenanceBadge kind="assigned" />
                        <span className="min-w-0 flex-1">
                          <KeyValue k={`custom.${k}`} v={v} />
                        </span>
                      </div>
                    ))}
                </div>
              )}
            </TabsContent>

            <TabsContent value="raw">
              <JsonView
                data={{
                  id: chunk.id,
                  index: chunk.index,
                  strategy: chunk.strategy,
                  charStart: chunk.charStart,
                  charEnd: chunk.charEnd,
                  characters: chunk.characters,
                  estimatedTokens: chunk.estimatedTokens,
                  blockIds: chunk.blockIds,
                  sectionId: chunk.sectionId,
                  metadata: chunk.metadata,
                  metadataProvenance: chunk.metadataProvenance,
                }}
                defaultOpenDepth={1}
              />
            </TabsContent>
          </Tabs>
        </div>
      )}
    </div>
  );
}

export function ChunkCardSkeleton({ className }: { className?: string }) {
  return <div className={cn('h-10 animate-pulse rounded-lg border border-border bg-surface-2', className)} />;
}
