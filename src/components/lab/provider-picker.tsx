'use client';

import * as React from 'react';
import { CloudOff, Cloud, Lock } from 'lucide-react';
import type { ProviderDescriptor } from '@/core/types';
import { useExperiment } from './experiment-context';
import { ApiKeyPanel } from './api-key-panel';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

function Row({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string;
  options: ProviderDescriptor[];
  value: string;
  onChange: (id: string) => void;
  disabled: boolean;
}) {
  const current = options.find((o) => o.id === value);
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <Label>{label}</Label>
        {current && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="flex items-center">
                <Badge variant={current.isExternal ? 'warn' : 'ok'}>
                  {current.isExternal ? 'sends data out' : 'local'}
                </Badge>
              </span>
            </TooltipTrigger>
            <TooltipContent>{current.notes}</TooltipContent>
          </Tooltip>
        )}
      </div>
      <Select value={value} onValueChange={onChange} disabled={disabled || options.length === 0}>
        <SelectTrigger className="h-7 text-xs">
          <SelectValue placeholder="Select a provider" />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.id} value={o.id} disabled={!o.available} className="text-xs">
              <span className="flex items-center gap-1.5">
                {o.isExternal ? <Cloud className="h-3 w-3" /> : <CloudOff className="h-3 w-3" />}
                {o.label}
                {!o.available && <Lock className="h-3 w-3 opacity-60" />}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {current && !current.available && (
        <p className="text-[10px] leading-relaxed text-warn">{current.unavailableReason}</p>
      )}
    </div>
  );
}

export function ProviderPicker() {
  const { catalog, experiment, updateConfig, busy } = useExperiment();
  if (!catalog || !experiment) return null;

  const providers = experiment.config.providers;

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Row
          label="Embeddings"
          options={catalog.embeddings}
          value={providers.embedding}
          disabled={busy.any}
          onChange={(embedding) => void updateConfig({ providers: { embedding } })}
        />
        <Row
          label="Vector store"
          options={catalog.vectorStores}
          value={providers.vectorStore}
          disabled={busy.any}
          onChange={(vectorStore) => void updateConfig({ providers: { vectorStore } })}
        />
        <Row
          label="Answer model"
          options={catalog.llms}
          value={providers.llm}
          disabled={busy.any}
          onChange={(llm) => void updateConfig({ providers: { llm } })}
        />
        <Row
          label="Reranker"
          options={catalog.rerankers}
          value={providers.reranker}
          disabled={busy.any}
          onChange={(reranker) => void updateConfig({ providers: { reranker } })}
        />
      </div>

      <div className="rounded-md border border-border bg-surface-2 p-2.5">
        <ApiKeyPanel />
      </div>

      <p className="rounded-md border border-border bg-surface-2 px-2.5 py-2 text-[10px] leading-relaxed text-muted-foreground">
        {catalog.fullyLocal ? (
          <>
            No external provider credentials are configured on the server, so every stage runs locally in your browser
            and no document text leaves this device. Add keys to <code className="font-mono">.env.local</code> to enable
            external providers — they stay server-side and are never sent to the browser.
          </>
        ) : (
          <>
            Providers marked <span className="text-warn">sends data out</span> transmit your question and the retrieved
            chunk text to that vendor when selected. Credentials stay on the server; only the calls that need them are
            proxied through RAGLab&apos;s API.
          </>
        )}
      </p>
    </div>
  );
}
