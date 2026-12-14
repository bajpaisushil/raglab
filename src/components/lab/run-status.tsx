'use client';

import * as React from 'react';
import { AlertCircle, HardDriveDownload, Loader2, Sparkles, Square, X } from 'lucide-react';
import { useExperiment } from './experiment-context';
import { Button } from '@/components/ui/button';
import { Meter } from '@/components/ui/progress';
import { LOCAL_LLM_ID } from '@/providers/llms';

/**
 * Live status + error surface.
 *
 * Errors are never swallowed. When a hosted API key hits its quota or fails,
 * the exact reason is shown alongside an explicit prompt asking the user if
 * they want to install and switch to the local on-device model instead.
 */
export function RunStatus() {
  const {
    busy,
    status,
    progress,
    error,
    errorInfo,
    canCancel,
    cancelActiveRun,
    clearError,
    experiment,
    localLLMReady,
    installAndUseLocalLLM,
    useExtractiveBaseline,
  } = useExperiment();

  if (!busy.any && !error) return null;

  const showLocalPrompt =
    Boolean(errorInfo?.suggestLocalInstall) &&
    Boolean(experiment) &&
    !(experiment?.config.providers.llm === LOCAL_LLM_ID && localLLMReady);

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
          {canCancel && (
            <Button
              variant="ghost"
              size="xs"
              onClick={cancelActiveRun}
              className="shrink-0 gap-1 text-muted-foreground hover:text-foreground"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              Cancel
            </Button>
          )}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="text-xs font-semibold text-destructive">
                {errorInfo?.title ?? 'Something went wrong'}
              </div>
              {errorInfo?.message && (
                <p className="text-xs leading-relaxed text-foreground">{errorInfo.message}</p>
              )}
              <p className="break-words rounded bg-background/70 px-2 py-1 font-mono text-[11px] leading-relaxed text-muted-foreground">
                {error}
              </p>
            </div>
            <Button variant="ghost" size="icon-sm" onClick={clearError} aria-label="Dismiss error">
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>

          {showLocalPrompt && (
            <div className="flex flex-wrap items-center gap-2 border-t border-destructive/20 pt-2 pl-6">
              <span className="text-[11px] font-medium text-foreground">
                {localLLMReady
                  ? 'Switch to your installed local model?'
                  : 'Install the local on-device model to continue without an API key?'}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  disabled={busy.any}
                  onClick={() => void installAndUseLocalLLM(true)}
                  className="gap-1"
                >
                  <HardDriveDownload className="h-3 w-3" />
                  {localLLMReady ? 'Use local Qwen2.5-0.5B' : 'Install local model (Qwen2.5-0.5B · ~483 MB)'}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy.any}
                  onClick={() => void useExtractiveBaseline(true)}
                  className="gap-1"
                >
                  <Sparkles className="h-3 w-3" />
                  Use instant extractive baseline (0 MB)
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
