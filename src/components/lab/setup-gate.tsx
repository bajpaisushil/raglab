'use client';

import * as React from 'react';
import { ArrowRight, Cloud, CloudOff, Lock } from 'lucide-react';
import { useExperiment } from './experiment-context';
import { QuickTune } from './quick-tune';
import { ApiKeyPanel } from './api-key-panel';
import { DEMO_LLM_ID } from '@/providers/llms';
import { DEMO_EMBEDDING_ID } from '@/providers/embeddings';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { formatNumber } from '@/lib/utils';

/**
 * The two decisions that change the answer most, asked once, immediately after
 * a document lands — while the user is still thinking about this document
 * rather than hunting for the setting that explains a bad result.
 *
 * Both are changeable afterwards from the Tune and Providers panels, so this
 * is a prompt and not a wizard: dismissing it costs nothing.
 */
export function SetupGate() {
  const { experiment, documents, chunkSet, catalog, updateConfig, busy } = useExperiment();
  const [dismissedFor, setDismissedFor] = React.useState<string | null>(null);

  const experimentId = experiment?.id ?? null;
  if (!experiment || !catalog || documents.length === 0) return null;
  if (dismissedFor === experimentId) return null;

  const llmId = experiment.config.providers.llm;
  const current = catalog.llms.find((d) => d.id === llmId);
  const chunks = chunkSet?.chunks.length ?? 0;
  const embeddingId = experiment.config.providers.embedding;
  const embedder = catalog.embeddings.find((d) => d.id === embeddingId);

  return (
    <Card className="border-primary/40">
      <CardHeader className="pb-3">
        <CardTitle>Before you ask</CardTitle>
        <CardDescription>
          {formatNumber(documents.length)} document{documents.length === 1 ? '' : 's'} parsed into{' '}
          {formatNumber(chunks)} chunk{chunks === 1 ? '' : 's'}. These two settings change the answer more than
          anything else — worth a look now. Both stay editable afterwards.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label>1 · Answer model</Label>
            {current && (
              <Badge variant={current.isExternal ? 'warn' : 'ok'}>
                {current.isExternal ? 'sends data out' : 'local'}
              </Badge>
            )}
          </div>
          <Select
            value={llmId}
            disabled={busy.any}
            onValueChange={(llm) => void updateConfig({ providers: { llm } })}
          >
            <SelectTrigger className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {catalog.llms.map((o) => (
                <SelectItem key={o.id} value={o.id} disabled={!o.available} className="text-xs">
                  <span className="flex min-w-0 items-center gap-1.5">
                    {o.isExternal ? <Cloud className="h-3 w-3 shrink-0" /> : <CloudOff className="h-3 w-3 shrink-0" />}
                    <span className="truncate">{o.label}</span>
                    {!o.available && <Lock className="h-3 w-3 shrink-0 opacity-60" />}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {llmId === DEMO_LLM_ID && (
            <p className="text-[10px] leading-relaxed text-warn">
              The extractive baseline copies whole sentences and cannot synthesise. It will decline any question whose
              answer is not written out in one sentence — &quot;who is this about?&quot; on a letter that only signs
              off with a name, for example.
            </p>
          )}
          <div className="rounded-md border border-border bg-surface-2 p-2">
            <ApiKeyPanel />
          </div>
        </div>

        <div className="space-y-1.5 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <Label>2 · Embeddings</Label>
            {embedder && (
              <Badge variant={embedder.isExternal ? 'warn' : 'ok'}>
                {embedder.isExternal ? 'sends data out' : 'local'}
              </Badge>
            )}
          </div>
          <Select
            value={embeddingId}
            disabled={busy.any}
            onValueChange={(embedding) => void updateConfig({ providers: { embedding } })}
          >
            <SelectTrigger className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {catalog.embeddings.map((o) => (
                <SelectItem key={o.id} value={o.id} disabled={!o.available} className="text-xs">
                  <span className="flex min-w-0 items-center gap-1.5">
                    {o.isExternal ? <Cloud className="h-3 w-3 shrink-0" /> : <CloudOff className="h-3 w-3 shrink-0" />}
                    <span className="truncate">{o.label}</span>
                    {!o.available && <Lock className="h-3 w-3 shrink-0 opacity-60" />}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {embeddingId === DEMO_EMBEDDING_ID ? (
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              The default matches shared <em>words</em>, not meaning — &quot;car&quot; will not find
              &quot;automobile&quot;. It needs no download and works with the network off, which is what lets you
              verify that nothing leaves this device. <span className="font-medium text-foreground">Local MiniLM</span>{' '}
              gives real semantic retrieval for a one-time 23 MB download, after which it is equally offline.
            </p>
          ) : (
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              Real semantic embeddings, computed here. The first run downloads the weights once and caches them; after
              that this works with the network off.
            </p>
          )}
        </div>

        <div className="space-y-1.5 border-t border-border pt-3">
          <Label>3 · Chunking and retrieval</Label>
          <QuickTune />
        </div>

        <Button className="w-full gap-1.5" onClick={() => setDismissedFor(experimentId)}>
          Start asking
          <ArrowRight className="h-3.5 w-3.5" />
        </Button>
      </CardContent>
    </Card>
  );
}
