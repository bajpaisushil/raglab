'use client';

import * as React from 'react';
import { RotateCcw } from 'lucide-react';
import type { ContextTemplate } from '@/core/types';
import { DEFAULT_CONTEXT_TEMPLATE } from '@/core/experiments/config';
import { useExperiment } from './experiment-context';
import { useDebounced, useOnChange } from '@/lib/hooks';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { InfoHint } from '@/components/ui/tooltip';

/** The per-block header toggles, in the order they are rendered into the prompt. */
const HEADER_FIELDS: { key: keyof ContextTemplate; label: string; hint: string }[] = [
  {
    key: 'includeCitationLabel',
    label: 'Citation label',
    hint: 'The [1], [2] marker. Without it the model has nothing to cite by, and grounded answers become unverifiable.',
  },
  {
    key: 'includeDocumentName',
    label: 'Document name',
    hint: 'Lets the model distinguish two sources that say different things. Costs tokens on every block.',
  },
  {
    key: 'includePage',
    label: 'Page number',
    hint: 'Useful for citations back into a PDF. Only meaningful when the parser extracted real page numbers.',
  },
  {
    key: 'includeSection',
    label: 'Section',
    hint: 'The inferred heading breadcrumb. Worthless when structure confidence is low — it will repeat the same fallback section on every block.',
  },
];

/**
 * The prompt half of the pipeline. Retrieval decides *which* chunks reach the
 * model; this decides what the model actually reads — the system instruction
 * and how much provenance rides along with each block. Both change the answer,
 * and only one of them was previously reachable from the UI.
 */
export function ContextControls() {
  const { experiment, updateConfig, busy } = useExperiment();
  const [local, setLocal] = React.useState<ContextTemplate | null>(experiment?.config.context ?? null);

  const experimentId = experiment?.id;
  React.useEffect(() => {
    setLocal(experiment?.config.context ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [experimentId]);

  // Typing in a textarea should not re-render the prompt on every keystroke.
  const debounced = useDebounced(local, 400);
  useOnChange(debounced, (cfg) => {
    if (cfg) void updateConfig({ context: cfg });
  });

  if (!experiment || !local) return null;

  const set = (patch: Partial<ContextTemplate>) => setLocal((c) => (c ? { ...c, ...patch } : c));
  const isDefault = JSON.stringify(local) === JSON.stringify(DEFAULT_CONTEXT_TEMPLATE);

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <Label className="flex items-center gap-1">
          System instruction
          <InfoHint>
            Sent above the retrieved blocks. The demo answerer ignores it — it is extractive and follows no
            instructions — but every external model reads it, and it is where grounding and abstention behaviour is
            won or lost.
          </InfoHint>
        </Label>
        <textarea
          value={local.system}
          disabled={busy.any}
          onChange={(e) => set({ system: e.target.value })}
          rows={6}
          spellCheck={false}
          className="w-full resize-y rounded-md border border-border bg-surface px-2 py-1.5 font-mono text-[11px] leading-relaxed outline-none focus:border-primary/60 disabled:opacity-50"
        />
      </div>

      <div className="space-y-1.5">
        <Label className="flex items-center gap-1">
          Per-block headers
          <InfoHint>
            Rendered above each chunk&apos;s text. Every line costs tokens on every block, so on a 10-block context
            four headers is forty lines of overhead competing with the content for the budget.
          </InfoHint>
        </Label>
        <div className="grid gap-1 sm:grid-cols-2">
          {HEADER_FIELDS.map((f) => (
            <div
              key={String(f.key)}
              className="flex items-center justify-between gap-2 rounded-md border border-border bg-surface px-2 py-1"
            >
              <span className="flex items-center gap-1 text-[11px]">
                {f.label}
                <InfoHint>{f.hint}</InfoHint>
              </span>
              <Switch
                checked={Boolean(local[f.key])}
                disabled={busy.any}
                onCheckedChange={(v) => set({ [f.key]: v } as Partial<ContextTemplate>)}
              />
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-1">
        <Label className="flex items-center gap-1">
          Block separator
          <InfoHint>
            Placed between blocks. A visible delimiter helps a model tell two sources apart instead of reading the
            context as one run-on passage.
          </InfoHint>
        </Label>
        <input
          value={local.blockSeparator.replace(/\n/g, '\\n')}
          disabled={busy.any}
          onChange={(e) => set({ blockSeparator: e.target.value.replace(/\\n/g, '\n') })}
          spellCheck={false}
          className="h-7 w-full rounded-md border border-border bg-surface px-2 font-mono text-[11px] outline-none focus:border-primary/60 disabled:opacity-50"
        />
        <p className="text-[10px] text-muted-foreground">
          Use <code className="font-mono">\n</code> for a newline.
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
        <span className="text-[10px] text-muted-foreground">
          {isDefault ? 'Default template' : 'Modified from default'}
        </span>
        <Button
          variant="ghost"
          size="xs"
          disabled={busy.any || isDefault}
          onClick={() => setLocal({ ...DEFAULT_CONTEXT_TEMPLATE })}
          className="gap-1"
        >
          <RotateCcw className="h-3 w-3" />
          Reset
        </Button>
      </div>
    </div>
  );
}
