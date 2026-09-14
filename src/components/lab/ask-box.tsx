'use client';

import * as React from 'react';
import { CornerDownLeft, Loader2, Search, Sparkles } from 'lucide-react';
import { useExperiment } from './experiment-context';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { DEMO_QUESTIONS } from '@/core/demo';
import { cn } from '@/lib/utils';

export function AskBox({
  className,
  showSuggestions = true,
  autoFocus = false,
}: {
  className?: string;
  showSuggestions?: boolean;
  autoFocus?: boolean;
}) {
  const { runRetrieval, runAnswer, busy, experiment } = useExperiment();
  const [query, setQuery] = React.useState('');

  const disabled = busy.any || !experiment || experiment.counts.chunks === 0;

  const submit = (withAnswer: boolean) => {
    const q = query.trim();
    if (!q) return;
    void (withAnswer ? runAnswer(q) : runRetrieval(q));
  };

  return (
    <div className={cn('space-y-2', className)}>
      <div className="relative">
        <Textarea
          value={query}
          autoFocus={autoFocus}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit(true);
            }
          }}
          placeholder="Ask a question about the indexed documents…"
          className="min-h-[72px] resize-y pr-2 text-sm"
        />
        <span className="pointer-events-none absolute bottom-1.5 right-2 flex items-center gap-1 text-[10px] text-muted-foreground">
          <CornerDownLeft className="h-2.5 w-2.5" />
          ⌘↵ to answer
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => submit(true)} disabled={disabled || !query.trim()} className="gap-1.5">
          {busy.answering ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          Retrieve + answer
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => submit(false)}
          disabled={disabled || !query.trim()}
          className="gap-1.5"
        >
          {busy.retrieving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
          Retrieve only
        </Button>
        {experiment && experiment.counts.chunks === 0 && (
          <span className="text-[10px] text-muted-foreground">Chunk and index a document first.</span>
        )}
      </div>

      {showSuggestions && experiment?.source === 'demo' && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {DEMO_QUESTIONS.map((q) => (
            <button
              key={q}
              type="button"
              onClick={() => setQuery(q)}
              className="rounded border border-border bg-surface px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
            >
              {q}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
