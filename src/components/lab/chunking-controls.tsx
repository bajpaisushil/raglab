'use client';

import * as React from 'react';
import { RotateCcw } from 'lucide-react';
import type { ChunkingConfig, ChunkingStrategy } from '@/core/types';
import { STRATEGY_INFO } from '@/core/chunking';
import { DEFAULT_CHUNKING } from '@/core/types/chunk';
import { useExperiment } from './experiment-context';
import { useDebounced, useOnChange } from '@/lib/hooks';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { InfoHint } from '@/components/ui/tooltip';

const STRATEGIES: ChunkingStrategy[] = ['fixed', 'recursive', 'sentence', 'structure'];

function NumberControl({
  label,
  value,
  min,
  max,
  step = 10,
  unit,
  hint,
  onChange,
  disabled,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  hint?: React.ReactNode;
  onChange: (v: number) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label className="flex items-center gap-1">
          {label}
          {hint && <InfoHint>{hint}</InfoHint>}
        </Label>
        <div className="flex items-center gap-1">
          <Input
            type="number"
            value={value}
            min={min}
            max={max}
            disabled={disabled}
            onChange={(e) => {
              const n = Number.parseInt(e.target.value, 10);
              if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
            }}
            className="h-6 w-20 px-1.5 text-right font-mono text-[11px]"
          />
          {unit && <span className="w-6 text-[10px] text-muted-foreground">{unit}</span>}
        </div>
      </div>
      <Slider
        value={[value]}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onValueChange={([v]) => onChange(v)}
      />
    </div>
  );
}

export function ChunkingControls() {
  const { experiment, updateConfig, busy } = useExperiment();
  const [local, setLocal] = React.useState<ChunkingConfig | null>(experiment?.config.chunking ?? null);

  // Keep the local draft in sync when the experiment changes underneath us
  // (switching experiments, cloning) without clobbering an in-flight edit.
  const experimentId = experiment?.id;
  React.useEffect(() => {
    setLocal(experiment?.config.chunking ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [experimentId]);

  const debounced = useDebounced(local, 350);
  useOnChange(debounced, (cfg) => {
    if (cfg) void updateConfig({ chunking: cfg });
  });

  if (!experiment || !local) return null;

  const set = (patch: Partial<ChunkingConfig>) => setLocal((c) => (c ? { ...c, ...patch } : c));
  const info = STRATEGY_INFO[local.strategy];
  const isTokens = local.unit === 'tokens';
  const sizeMax = isTokens ? 2000 : 8000;
  const overlapWarning = local.chunkOverlap >= local.chunkSize * 0.5;

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label>Strategy</Label>
        <Select
          value={local.strategy}
          disabled={busy.any}
          onValueChange={(strategy) => set({ strategy: strategy as ChunkingStrategy })}
        >
          <SelectTrigger className="h-8 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STRATEGIES.map((s) => (
              <SelectItem key={s} value={s} className="text-xs">
                {STRATEGY_INFO[s].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="space-y-1 rounded-md border border-border bg-surface-2 px-2.5 py-2">
          <p className="text-[11px] leading-relaxed">{info.description}</p>
          <p className="text-[10px] leading-relaxed text-muted-foreground">
            <span className="font-medium text-foreground">Best for:</span> {info.bestFor}
          </p>
          <p className="text-[10px] leading-relaxed text-muted-foreground">
            <span className="font-medium text-warn">Trade-off:</span> {info.tradeoff}
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2">
        <Label className="flex items-center gap-1">
          Size unit
          <InfoHint>
            Token counts in RAGLab are estimated without a tokenizer dependency — accurate to roughly ±12% on English
            prose. Character sizing is exact; token sizing is convenient but approximate.
          </InfoHint>
        </Label>
        <div className="flex items-center gap-2 text-[11px]">
          <span className={!isTokens ? 'font-medium' : 'text-muted-foreground'}>characters</span>
          <Switch
            checked={isTokens}
            disabled={busy.any}
            onCheckedChange={(checked) =>
              set({
                unit: checked ? 'tokens' : 'characters',
                // Convert so the slider does not jump to a nonsensical value.
                chunkSize: checked ? Math.round(local.chunkSize / 3.8) : Math.round(local.chunkSize * 3.8),
                chunkOverlap: checked ? Math.round(local.chunkOverlap / 3.8) : Math.round(local.chunkOverlap * 3.8),
                minChunkSize: checked ? Math.round(local.minChunkSize / 3.8) : Math.round(local.minChunkSize * 3.8),
                maxChunkSize: checked ? Math.round(local.maxChunkSize / 3.8) : Math.round(local.maxChunkSize * 3.8),
              })
            }
          />
          <span className={isTokens ? 'font-medium' : 'text-muted-foreground'}>tokens</span>
        </div>
      </div>

      <NumberControl
        label="Chunk size"
        value={local.chunkSize}
        min={isTokens ? 20 : 100}
        max={sizeMax}
        step={isTokens ? 10 : 50}
        unit={isTokens ? 'tok' : 'ch'}
        disabled={busy.any}
        onChange={(chunkSize) => set({ chunkSize })}
        hint="The target size for each chunk. Smaller chunks retrieve more precisely but lose surrounding context; larger chunks preserve context but dilute the embedding."
      />

      <div className="space-y-1">
        <NumberControl
          label="Chunk overlap"
          value={local.chunkOverlap}
          min={0}
          max={Math.max(10, Math.floor(local.chunkSize * 0.9))}
          step={isTokens ? 5 : 10}
          unit={isTokens ? 'tok' : 'ch'}
          disabled={busy.any}
          onChange={(chunkOverlap) => set({ chunkOverlap })}
          hint="Text repeated from the end of the previous chunk. Overlap stops a fact being split across a boundary, at the cost of duplicating content in the index."
        />
        {overlapWarning && (
          <p className="text-[10px] text-warn">
            Overlap is {Math.round((local.chunkOverlap / local.chunkSize) * 100)}% of the chunk size — most of the index
            will be duplicated text.
          </p>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <NumberControl
          label="Minimum size"
          value={local.minChunkSize}
          min={0}
          max={Math.max(10, local.chunkSize)}
          step={isTokens ? 5 : 10}
          disabled={busy.any}
          onChange={(minChunkSize) => set({ minChunkSize })}
          hint="Chunks below this are merged into a neighbour where possible. Tiny chunks embed poorly — there is not enough signal in them."
        />
        <NumberControl
          label="Maximum size"
          value={local.maxChunkSize}
          min={local.chunkSize}
          max={sizeMax * 2}
          step={isTokens ? 20 : 100}
          disabled={busy.any}
          onChange={(maxChunkSize) => set({ maxChunkSize })}
          hint="A hard ceiling. RAGLab warns rather than truncating, so you can see which content is oversized instead of silently losing it."
        />
      </div>

      {local.strategy === 'sentence' && (
        <NumberControl
          label="Sentences per chunk"
          value={local.sentencesPerChunk}
          min={0}
          max={40}
          step={1}
          disabled={busy.any}
          onChange={(sentencesPerChunk) => set({ sentencesPerChunk })}
          hint="0 means pack sentences until the size budget is reached. Any other value packs exactly that many sentences, ignoring the size target."
        />
      )}

      {local.strategy === 'structure' && (
        <div className="space-y-2">
          <label className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1 text-[11px]">
              Respect section boundaries
              <InfoHint>A chunk never spans two sections. Long sections are split internally instead.</InfoHint>
            </span>
            <Switch
              checked={local.respectSectionBoundaries}
              disabled={busy.any}
              onCheckedChange={(respectSectionBoundaries) => set({ respectSectionBoundaries })}
            />
          </label>
          <label className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1 text-[11px]">
              Keep heading with body
              <InfoHint>
                Prepends the section breadcrumb to each chunk. Critical when a section body is only meaningful with its
                heading — &ldquo;the limit is 30 days&rdquo; means nothing on its own.
              </InfoHint>
            </span>
            <Switch
              checked={local.keepHeadingWithBody}
              disabled={busy.any}
              onCheckedChange={(keepHeadingWithBody) => set({ keepHeadingWithBody })}
            />
          </label>
        </div>
      )}

      {local.strategy === 'recursive' && (
        <div className="space-y-1.5">
          <Label className="flex items-center gap-1">
            Separators
            <InfoHint>
              Tried in order, most-preferred first. The splitter uses the first separator that yields pieces under the
              budget. An empty string at the end means &ldquo;cut hard if nothing else works&rdquo;.
            </InfoHint>
          </Label>
          <div className="flex flex-wrap gap-1">
            {local.separators.map((s, i) => (
              <Badge key={`${s}-${i}`} variant="outline" className="font-mono">
                {s === '' ? '∅' : JSON.stringify(s).slice(1, -1)}
              </Badge>
            ))}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
        <label className="flex items-center gap-2">
          <Switch
            checked={local.stripWhitespace}
            disabled={busy.any}
            onCheckedChange={(stripWhitespace) => set({ stripWhitespace })}
          />
          <span className="text-[11px]">Collapse whitespace</span>
        </label>
        <Button
          variant="ghost"
          size="xs"
          disabled={busy.any}
          onClick={() => setLocal({ ...DEFAULT_CHUNKING, separators: [...DEFAULT_CHUNKING.separators] })}
          className="gap-1"
        >
          <RotateCcw className="h-3 w-3" />
          Reset
        </Button>
      </div>
    </div>
  );
}
