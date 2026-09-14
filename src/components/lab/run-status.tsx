'use client';

import * as React from 'react';
import { AlertCircle, Loader2, X } from 'lucide-react';
import { useExperiment } from './experiment-context';
import { Button } from '@/components/ui/button';
import { Meter } from '@/components/ui/progress';

/** Live status + error surface. Errors are shown verbatim, never swallowed. */
export function RunStatus() {
  const { busy, status, progress, error, clearError } = useExperiment();

  if (!busy.any && !error) return null;

  return (
    <div className="space-y-2">
      {busy.any && (
        <div className="flex items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
          <span className="min-w-0 flex-1 truncate text-xs">{status ?? 'Working…'}</span>
          {progress !== null && (
            <span className="tabular w-24 shrink-0">
              <Meter value={progress} />
            </span>
          )}
        </div>
      )}
      {error && (
        <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
          <span className="min-w-0 flex-1 text-xs leading-relaxed">{error}</span>
          <Button variant="ghost" size="icon-sm" onClick={clearError} aria-label="Dismiss error">
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}
