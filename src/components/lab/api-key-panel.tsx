'use client';

import * as React from 'react';
import { Eye, EyeOff, KeyRound } from 'lucide-react';
import type { ClientKeys } from '@/providers/resolve';
import { ANTHROPIC_LLM_ID, GOOGLE_LLM_ID, OPENAI_LLM_ID } from '@/providers/llms';
import { useExperiment } from './experiment-context';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { InfoHint } from '@/components/ui/tooltip';

const FIELDS: { key: keyof ClientKeys; id: string; label: string; placeholder: string; envVar: string }[] = [
  { key: 'anthropic', id: ANTHROPIC_LLM_ID, label: 'Claude', placeholder: 'sk-ant-…', envVar: 'ANTHROPIC_API_KEY' },
  { key: 'openai', id: OPENAI_LLM_ID, label: 'GPT', placeholder: 'sk-…', envVar: 'OPENAI_API_KEY' },
  { key: 'google', id: GOOGLE_LLM_ID, label: 'Gemini', placeholder: 'AIza…', envVar: 'GOOGLE_API_KEY' },
];

/**
 * Bring-your-own-key entry.
 *
 * A key typed here overrides the server's for this browser session and is held
 * in React state alone: not localStorage, not the experiment config, not the
 * JSON export. Closing the tab loses it, which is the same promise the rest of
 * the product makes about your documents.
 */
export function ApiKeyPanel() {
  const { apiKeys, setApiKey, catalog, busy } = useExperiment();
  const [revealed, setRevealed] = React.useState<Record<string, boolean>>({});

  if (!catalog) return null;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
        <Label className="flex items-center gap-1">
          Your API keys
          <InfoHint>
            Optional. A key here takes precedence over the server&apos;s for this session only — it is kept in memory,
            never written to storage, never saved into an experiment and never included in an export. It is sent with
            each request to the provider you selected it for, and to no other.
          </InfoHint>
        </Label>
      </div>

      <div className="space-y-1.5">
        {FIELDS.map((f) => {
          const own = apiKeys[f.key];
          // `catalog` is already corrected for this tab's keys, so a provider
          // is only 'server key' when it is available without one of ours.
          const serverHasKey = Boolean(catalog.llms.find((d) => d.id === f.id)?.available) && !own;
          const show = revealed[f.key] ?? false;
          return (
            <div key={f.key} className="space-y-0.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium">{f.label}</span>
                {own ? (
                  <Badge variant="ok">your key</Badge>
                ) : serverHasKey ? (
                  <Badge variant="outline">server key</Badge>
                ) : (
                  <Badge variant="outline">not set</Badge>
                )}
              </div>
              <div className="flex items-center gap-1">
                <Input
                  type={show ? 'text' : 'password'}
                  value={own ?? ''}
                  placeholder={serverHasKey ? `using ${f.envVar}` : f.placeholder}
                  disabled={busy.any}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setApiKey(f.key, e.target.value)}
                  className="h-7 flex-1 font-mono text-[11px]"
                />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={show ? `Hide ${f.label} key` : `Show ${f.label} key`}
                  disabled={!own}
                  onClick={() => setRevealed((r) => ({ ...r, [f.key]: !show }))}
                >
                  {show ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <p className="text-[10px] leading-relaxed text-muted-foreground">
        Keys live in this tab&apos;s memory and are gone when you close it. For a key that persists across restarts,
        put it in <code className="font-mono">.env.local</code> instead, where it stays server-side.
      </p>
    </div>
  );
}
