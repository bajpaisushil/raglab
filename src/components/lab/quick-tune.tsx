'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowRight, RotateCcw } from 'lucide-react';
import type { ChunkingConfig, ChunkingStrategy, RetrievalMode } from '@/core/types';
import { STRATEGY_INFO } from '@/core/chunking';
import { DEFAULT_CHUNKING } from '@/core/types/chunk';
import { useExperiment } from './experiment-context';
import { useDebounced, useOnChange } from '@/lib/hooks';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { InfoHint } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

const STRATEGIES: ChunkingStrategy[] = ['fixed', 'recursive', 'sentence', 'structure'];
const MODES: { value: RetrievalMode; label: string }[] = [
  { value: 'vector', label: 'Vector' },
  { value: 'keyword', label: 'Keyword' },
  { value: 'hybrid', label: 'Hybrid' },
];

/** Slider plus a typed number box, the pairing used throughout the lab. */
function Knob({
  label,
  value,
  min,
  max,
  step = 1,
  unit,
  hint,
  onChange,
  disabled,
  warn,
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
  warn?: string;
}) {
  return (
    <div className="space-y-1">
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
            step={step}
            disabled={disabled}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
            }}
            className="h-6 w-[4.5rem] px-1.5 text-right font-mono text-[11px]"
          />
          {unit && <span className="w-5 text-[10px] text-muted-foreground">{unit}</span>}
        </div>
      </div>
      <Slider value={[value]} min={min} max={max} step={step} disabled={disabled} onValueChange={([v]) => onChange(v)} />
      {warn && <p className="text-[10px] leading-snug text-warn">{warn}</p>}
    </div>
  );
}

/**
 * The knobs worth turning between two consecutive questions, on the page where
 * you ask them. Everything that needs room to explain itself — strategy
 * trade-offs, min/max bounds, the metadata filter builder, fusion weighting —
 * stays on its own page and is linked from here.
 */
export function QuickTune() {
  const { experiment, updateConfig, busy, chunkSet } = useExperiment();
  const [local, setLocal] = React.useState<ChunkingConfig | null>(experiment?.config.chunking ?? null);

  // Resync when the experiment changes underneath us (switch, clone) without
  // clobbering an edit that is still in flight.
  const experimentId = experiment?.id;
  React.useEffect(() => {
    setLocal(experiment?.config.chunking ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [experimentId]);

  // Chunking re-runs the whole pipeline, so the controls stay live while the
  // expensive work waits for the slider to stop moving.
  const debounced = useDebounced(local, 350);
  useOnChange(debounced, (cfg) => {
    if (cfg) void updateConfig({ chunking: cfg });
  });

  if (!experiment || !local) return null;

  const r = experiment.config.retrieval;
  const setChunking = (patch: Partial<ChunkingConfig>) => setLocal((c) => (c ? { ...c, ...patch } : c));
  const setRetrieval = (patch: Partial<typeof r>) => void updateConfig({ retrieval: patch });

  const isTokens = local.unit === 'tokens';
  const chunkCount = chunkSet?.chunks.length ?? 0;
  const overlapTooBig = local.chunkOverlap >= local.chunkSize * 0.5;

  return (
    <Tabs defaultValue="chunking">
      <TabsList className="w-full">
        <TabsTrigger value="chunking" className="flex-1">
          Chunking
        </TabsTrigger>
        <TabsTrigger value="retrieval" className="flex-1">
          Retrieval
        </TabsTrigger>
      </TabsList>

      <TabsContent value="chunking" className="space-y-3 pt-3">
        <div className="space-y-1">
          <Label>Strategy</Label>
          <Select
            value={local.strategy}
            disabled={busy.any}
            onValueChange={(s) => setChunking({ strategy: s as ChunkingStrategy })}
          >
            <SelectTrigger className="h-7 text-xs">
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
        </div>

        <Knob
          label="Chunk size"
          value={local.chunkSize}
          min={isTokens ? 20 : 100}
          max={isTokens ? 2000 : 8000}
          step={isTokens ? 10 : 50}
          unit={isTokens ? 'tok' : 'ch'}
          disabled={busy.any}
          onChange={(chunkSize) => setChunking({ chunkSize })}
          hint="Smaller chunks retrieve more precisely but lose surrounding context; larger chunks preserve context but dilute the embedding."
        />

        <Knob
          label="Overlap"
          value={local.chunkOverlap}
          min={0}
          max={Math.max(10, Math.round(local.chunkSize * 0.8))}
          step={isTokens ? 5 : 10}
          unit={isTokens ? 'tok' : 'ch'}
          disabled={busy.any}
          onChange={(chunkOverlap) => setChunking({ chunkOverlap })}
          warn={overlapTooBig ? 'Overlap is at least half the chunk size — most text will be indexed twice.' : undefined}
          hint="Text repeated at chunk boundaries so a fact split across a boundary still appears whole in one chunk."
        />

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <Label className="flex items-center gap-1">
            Size unit
            <InfoHint>
              Token counts are estimated without a tokenizer — accurate to roughly ±12% on English prose. Character
              sizing is exact.
            </InfoHint>
          </Label>
          <div className="flex items-center gap-2 text-[11px]">
            <span className={!isTokens ? 'font-medium' : 'text-muted-foreground'}>ch</span>
            <Switch
              checked={isTokens}
              disabled={busy.any}
              onCheckedChange={(checked) =>
                setChunking({
                  unit: checked ? 'tokens' : 'characters',
                  // Convert so the sliders do not jump to nonsensical values.
                  chunkSize: checked ? Math.round(local.chunkSize / 3.8) : Math.round(local.chunkSize * 3.8),
                  chunkOverlap: checked ? Math.round(local.chunkOverlap / 3.8) : Math.round(local.chunkOverlap * 3.8),
                  minChunkSize: checked ? Math.round(local.minChunkSize / 3.8) : Math.round(local.minChunkSize * 3.8),
                  maxChunkSize: checked ? Math.round(local.maxChunkSize / 3.8) : Math.round(local.maxChunkSize * 3.8),
                })
              }
            />
            <span className={isTokens ? 'font-medium' : 'text-muted-foreground'}>tok</span>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
          <Button
            variant="ghost"
            size="xs"
            disabled={busy.any}
            onClick={() => setLocal({ ...DEFAULT_CHUNKING })}
            className="gap-1"
          >
            <RotateCcw className="h-3 w-3" />
            Reset
          </Button>
          <Link href="/chunks" className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline">
            All chunking controls
            <ArrowRight className="h-3 w-3" />
          </Link>
        </div>
      </TabsContent>

      <TabsContent value="retrieval" className="space-y-3 pt-3">
        <div className="space-y-1">
          <Label>Mode</Label>
          <div className="grid grid-cols-3 gap-1">
            {MODES.map((m) => (
              <button
                key={m.value}
                type="button"
                disabled={busy.any}
                onClick={() => setRetrieval({ mode: m.value })}
                className={cn(
                  'rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-50',
                  r.mode === m.value
                    ? 'border-primary bg-primary/10 font-medium text-primary'
                    : 'border-border bg-surface hover:border-primary/50',
                )}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>

        <Knob
          label="Top K"
          value={r.topK}
          min={1}
          max={Math.max(20, Math.min(50, chunkCount || 20))}
          disabled={busy.any}
          onChange={(topK) => setRetrieval({ topK })}
          warn={
            chunkCount > 0 && r.topK > chunkCount
              ? `Top K exceeds the ${chunkCount} chunks in the index — it cannot return more than everything.`
              : undefined
          }
          hint="How many candidates the search returns before thresholding and reranking."
        />

        <Knob
          label="Similarity threshold"
          value={r.similarityThreshold}
          min={0}
          max={1}
          step={0.01}
          disabled={busy.any}
          onChange={(similarityThreshold) => setRetrieval({ similarityThreshold })}
          hint="Candidates scoring below this are dropped. With the demo embedder a low score is collision noise rather than weak evidence, so a threshold that is too low admits junk."
        />

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <Label className="flex items-center gap-1">
            Reranking
            <InfoHint>A second pass that rescores candidates against the query directly, not by embedding distance.</InfoHint>
          </Label>
          <Switch
            checked={r.rerankEnabled}
            disabled={busy.any}
            onCheckedChange={(rerankEnabled) => setRetrieval({ rerankEnabled })}
          />
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
          <span className="text-[10px] text-muted-foreground">
            metadata filter {r.metadataFilterEnabled ? 'on' : 'off'}
          </span>
          <Link href="/retrieval" className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline">
            Filters and the funnel
            <ArrowRight className="h-3 w-3" />
          </Link>
        </div>
      </TabsContent>
    </Tabs>
  );
}
