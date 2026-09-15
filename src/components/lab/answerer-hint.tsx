'use client';

import * as React from 'react';
import { Sparkles } from 'lucide-react';
import { useExperiment } from './experiment-context';
import { chooseAuto, DEMO_LLM_ID, ANTHROPIC_LLM_ID, OPENAI_LLM_ID, GOOGLE_LLM_ID, LOCAL_LLM_ID } from '@/providers/llms';
import { Button } from '@/components/ui/button';

/**
 * Setting a key does not change the answerer, and nothing on screen said so.
 * A user who adds a credential and keeps getting extractive abstentions has no
 * way to tell the two facts apart, so the gap is named where it is felt —
 * next to the answer — rather than left for them to find in the picker.
 */
export function AnswererHint() {
  const { catalog, experiment, updateConfig, busy } = useExperiment();
  if (!catalog || !experiment) return null;

  // Only worth saying while the extractive baseline is selected.
  if (experiment.config.providers.llm !== DEMO_LLM_ID) return null;

  const availableById = (id: string) => Boolean(catalog.llms.find((d) => d.id === id)?.available);
  const choice = chooseAuto({
    anthropic: availableById(ANTHROPIC_LLM_ID),
    openai: availableById(OPENAI_LLM_ID),
    google: availableById(GOOGLE_LLM_ID),
    onDevice: availableById(LOCAL_LLM_ID),
  });

  // Nothing better is reachable, so there is nothing to suggest.
  if (choice.tier === 'extractive') return null;

  const target = catalog.llms.find((d) => d.id === choice.id);
  if (!target) return null;

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-2.5 py-2">
      <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
      <span className="min-w-0 flex-1 text-[11px] leading-relaxed">
        You are answering with the <span className="font-medium">extractive baseline</span>, which copies sentences and
        cannot synthesise. <span className="font-medium">{target.label}</span> is available
        {choice.sendsDataOut ? ' and would send the question and retrieved text to that vendor' : ' and runs on this device'}.
      </span>
      <Button
        size="xs"
        disabled={busy.any}
        onClick={() => void updateConfig({ providers: { llm: choice.id } })}
        className="shrink-0"
      >
        Use {target.label}
      </Button>
    </div>
  );
}
