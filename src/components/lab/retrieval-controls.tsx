'use client';

import * as React from 'react';
import type { FusionMethod, RetrievalMode } from '@/core/types';
import { useExperiment } from './experiment-context';
import { FilterBuilder } from './filter-builder';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { InfoHint } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

const MODES: { value: RetrievalMode; label: string; hint: string }[] = [
  {
    value: 'vector',
    label: 'Vector',
    hint: 'Pure embedding similarity. Finds semantically related text but can miss exact identifiers, product codes and rare terms.',
  },
  {
    value: 'keyword',
    label: 'Keyword',
    hint: 'BM25 only. Excellent on exact terms and rare words, blind to paraphrase.',
  },
  {
    value: 'hybrid',
    label: 'Hybrid',
    hint: 'Both arms, fused. Usually the most robust, at the cost of a second index and a fusion parameter to tune.',
  },
];

export function RetrievalControls() {
  const { experiment, updateConfig, busy, chunkSet } = useExperiment();
  if (!experiment) return null;

  const r = experiment.config.retrieval;
  const chunkCount = chunkSet?.chunks.length ?? 0;
  const set = (patch: Partial<typeof r>) => void updateConfig({ retrieval: patch });

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label>Retrieval mode</Label>
        <div className="grid grid-cols-3 gap-1">
          {MODES.map((m) => (
            <button
              key={m.value}
              type="button"
              disabled={busy.any}
              onClick={() => set({ mode: m.value })}
              title={m.hint}
              className={cn(
                'rounded-md border px-2 py-1.5 text-[11px] font-medium transition-colors',
                r.mode === m.value
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border bg-surface text-muted-foreground hover:text-foreground',
              )}
            >
              {m.label}
            </button>
          ))}
        </div>
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          {MODES.find((m) => m.value === r.mode)?.hint}
        </p>
      </div>

      {r.mode === 'hybrid' && (
        <div className="space-y-3 rounded-md border border-border bg-surface p-2.5">
          <div className="space-y-1.5">
            <Label className="flex items-center gap-1">
              Fusion
              <InfoHint>
                Reciprocal rank fusion combines the two rankings by position, so the raw score scales never have to be
                made comparable. Weighted fusion normalises both score lists first, which is more tunable but only
                meaningful within a single query.
              </InfoHint>
            </Label>
            <Select value={r.fusion} onValueChange={(fusion) => set({ fusion: fusion as FusionMethod })}>
              <SelectTrigger className="h-7 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="rrf" className="text-xs">
                  Reciprocal rank fusion
                </SelectItem>
                <SelectItem value="weighted" className="text-xs">
                  Weighted score blend
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          {r.fusion === 'weighted' && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label>Vector weight</Label>
                <span className="tabular text-[11px]">{r.hybridAlpha.toFixed(2)}</span>
              </div>
              <Slider
                value={[r.hybridAlpha]}
                min={0}
                max={1}
                step={0.05}
                disabled={busy.any}
                onValueChange={([hybridAlpha]) => set({ hybridAlpha })}
              />
              <div className="flex justify-between text-[9px] text-muted-foreground">
                <span>keyword only</span>
                <span>vector only</span>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label className="flex items-center gap-1">
            Top K
            <InfoHint>
              How many candidates the search returns before thresholding and reranking. Too low and the right chunk
              never gets considered; too high and the reranker has more noise to sift.
            </InfoHint>
          </Label>
          <Input
            type="number"
            value={r.topK}
            min={1}
            max={100}
            disabled={busy.any}
            onChange={(e) => {
              const n = Number.parseInt(e.target.value, 10);
              if (Number.isFinite(n)) set({ topK: Math.min(100, Math.max(1, n)) });
            }}
            className="h-6 w-16 px-1.5 text-right font-mono text-[11px]"
          />
        </div>
        <Slider
          value={[r.topK]}
          min={1}
          max={Math.max(20, Math.min(50, chunkCount || 20))}
          step={1}
          disabled={busy.any}
          onValueChange={([topK]) => set({ topK })}
        />
        {chunkCount > 0 && r.topK > chunkCount && (
          <p className="text-[10px] text-warn">
            Top K ({r.topK}) exceeds the {chunkCount} chunks in the index — it cannot return more than everything.
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label className="flex items-center gap-1">
            Similarity threshold
            <InfoHint>
              A floor on the similarity score, rescaled to 0–1. Useful to suppress weak matches, but a threshold that is
              too high silently returns nothing — RAGLab warns loudly when that happens.
            </InfoHint>
          </Label>
          <span className="tabular text-[11px]">{r.similarityThreshold.toFixed(2)}</span>
        </div>
        <Slider
          value={[r.similarityThreshold]}
          min={0}
          max={1}
          step={0.01}
          disabled={busy.any}
          onValueChange={([similarityThreshold]) => set({ similarityThreshold })}
        />
      </div>

      <div className="space-y-2 border-t border-border pt-3">
        <div className="flex items-center justify-between gap-2">
          <Label className="flex items-center gap-1">
            Reranking
            <InfoHint>
              A second pass that rescores the candidates against the query directly instead of by embedding distance.
              The bundled reranker is a lexical heuristic, not a trained cross-encoder — it is here to show the stage,
              and it says so in its rationale.
            </InfoHint>
          </Label>
          <Switch
            checked={r.rerankEnabled}
            disabled={busy.any}
            onCheckedChange={(rerankEnabled) => set({ rerankEnabled })}
          />
        </div>
        {r.rerankEnabled && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label>Keep after rerank</Label>
              <span className="tabular text-[11px]">{r.rerankTopN}</span>
            </div>
            <Slider
              value={[r.rerankTopN]}
              min={1}
              max={Math.max(2, r.topK)}
              step={1}
              disabled={busy.any}
              onValueChange={([rerankTopN]) => set({ rerankTopN })}
            />
            {r.rerankTopN >= r.topK && (
              <p className="text-[10px] text-warn">
                Keeping {r.rerankTopN} of {r.topK} candidates means reranking can reorder but never remove anything.
              </p>
            )}
          </div>
        )}
      </div>

      <div className="space-y-2 border-t border-border pt-3">
        <FilterBuilder />
      </div>

      <div className="space-y-2 border-t border-border pt-3">
        <div className="flex items-center justify-between gap-2">
          <Label className="flex items-center gap-1">
            Drop near-duplicates
            <InfoHint>
              Chunk overlap makes near-identical chunks common. Keeping both wastes context budget on the same sentence
              twice.
            </InfoHint>
          </Label>
          <Switch
            checked={r.dedupeNearDuplicates}
            disabled={busy.any}
            onCheckedChange={(dedupeNearDuplicates) => set({ dedupeNearDuplicates })}
          />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1">
            <Label>Max context chunks</Label>
            <Input
              type="number"
              value={r.maxContextChunks}
              min={1}
              max={50}
              disabled={busy.any}
              onChange={(e) => {
                const n = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(n)) set({ maxContextChunks: Math.min(50, Math.max(1, n)) });
              }}
              className="h-6 font-mono text-[11px]"
            />
          </div>
          <div className="space-y-1">
            <Label>Max context tokens</Label>
            <Input
              type="number"
              value={r.maxContextTokens}
              min={50}
              max={100000}
              step={100}
              disabled={busy.any}
              onChange={(e) => {
                const n = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(n)) set({ maxContextTokens: Math.min(100000, Math.max(50, n)) });
              }}
              className="h-6 font-mono text-[11px]"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
