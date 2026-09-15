'use client';

import * as React from 'react';
import { Check, ChevronRight, Eye, EyeOff, KeyRound, X } from 'lucide-react';
import type { ClientKeys } from '@/providers/resolve';
import { ANTHROPIC_LLM_ID, GOOGLE_LLM_ID, OPENAI_LLM_ID } from '@/providers/llms';
import { useExperiment } from './experiment-context';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { InfoHint } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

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
  // Typed but not yet applied. Kept separate from the live keys so a half-typed
  // credential is never sent, and so the button can say whether what is on
  // screen is actually in effect.
  const [draft, setDraft] = React.useState<Record<string, string>>({});
  const entered = Object.values(apiKeys).filter(Boolean).length;
  // Collapsed by default: `.env.local` is the path most people want, and three
  // password fields are a poor use of the panel for everyone who took it.
  const [open, setOpen] = React.useState(entered > 0);

  if (!catalog) return null;

  return (
    <div className="space-y-2">
      {/* The InfoHint renders its own <button>, so it has to sit beside the
          disclosure toggle rather than inside it: a button nested in a button
          is invalid HTML and breaks hydration. */}
      <div className="flex w-full items-center gap-1.5">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <KeyRound className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          {/* A plain span, not <Label>: a <label> inside a <button> can fire the
              click twice in some browsers. */}
          <span className="min-w-0 flex-1 truncate text-xs font-medium">Use your own API keys</span>
        </button>
        {entered > 0 && <Badge variant="ok">{entered} set</Badge>}
        <InfoHint>
          Optional. A key here takes precedence over the server&apos;s for this session only — it is kept in memory,
          never written to storage, never saved into an experiment and never included in an export. It is sent with
          each request to the provider you selected it for, and to no other.
        </InfoHint>
      </div>

      {!open ? null : (
      <>
      <div className="space-y-1.5">
        {FIELDS.map((f) => {
          const own = apiKeys[f.key];
          // `catalog` is already corrected for this tab's keys, so a provider
          // is only 'server key' when it is available without one of ours.
          const serverHasKey = Boolean(catalog.llms.find((d) => d.id === f.id)?.available) && !own;
          const show = revealed[f.key] ?? false;
          const typed = draft[f.key] ?? own ?? '';
          const dirty = typed.trim() !== (own ?? '');
          const apply = () => {
            setApiKey(f.key, typed);
            setDraft((d) => {
              const next = { ...d };
              delete next[f.key];
              return next;
            });
          };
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
                  value={typed}
                  placeholder={serverHasKey ? `using ${f.envVar}` : f.placeholder}
                  disabled={busy.any}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && dirty) apply();
                  }}
                  className="h-7 flex-1 font-mono text-[11px]"
                />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={show ? `Hide ${f.label} key` : `Show ${f.label} key`}
                  disabled={!typed}
                  onClick={() => setRevealed((r) => ({ ...r, [f.key]: !show }))}
                >
                  {show ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </Button>
                <Button
                  size="xs"
                  variant={dirty ? 'default' : 'outline'}
                  disabled={busy.any || !dirty}
                  onClick={apply}
                  className="shrink-0 gap-1"
                >
                  {dirty ? null : <Check className="h-3 w-3" />}
                  {dirty ? (own ? 'Update' : 'Save') : 'Saved'}
                </Button>
                {own && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Clear ${f.label} key`}
                    disabled={busy.any}
                    onClick={() => {
                      setDraft((d) => ({ ...d, [f.key]: '' }));
                      setApiKey(f.key, '');
                    }}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
              {dirty && (
                <p className="text-[10px] text-warn">Not applied yet — press Enter or {own ? 'Update' : 'Save'}.</p>
              )}
            </div>
          );
        })}
      </div>

      <p className="text-[10px] leading-relaxed text-muted-foreground">
        Keys live in this tab&apos;s memory and are gone when you close it. For a key that persists across restarts,
        put it in <code className="font-mono">.env.local</code> instead, where it stays server-side.
      </p>
      </>
      )}
    </div>
  );
}
