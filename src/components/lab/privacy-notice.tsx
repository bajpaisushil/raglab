'use client';

import * as React from 'react';
import { ShieldCheck, X } from 'lucide-react';
import { Button } from '@/components/ui/button';

const STORAGE_KEY = 'raglab-privacy-notice-dismissed';

/**
 * The wording here is deliberate. RAGLab does not claim to be "100% private" —
 * that claim would be false the moment a user selects an external provider.
 * It states what actually happens instead.
 */
export function PrivacyNotice() {
  const [dismissed, setDismissed] = React.useState(true);

  React.useEffect(() => {
    try {
      setDismissed(localStorage.getItem(STORAGE_KEY) === '1');
    } catch {
      setDismissed(false);
    }
  }, []);

  if (dismissed) return null;

  return (
    <div className="flex items-start gap-3 border-b border-border bg-surface-2 px-4 py-2.5 text-xs">
      <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
      <p className="flex-1 leading-relaxed text-muted-foreground">
        Documents are processed temporarily and are not intended to be permanently stored by RAGLab. Every upload
        belongs to an experiment that is deleted when you delete it or when it expires. External providers may receive
        your document text when you explicitly choose an external embedding or LLM provider — the provider picker says
        which ones do.
      </p>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Dismiss privacy notice"
        onClick={() => {
          setDismissed(true);
          try {
            localStorage.setItem(STORAGE_KEY, '1');
          } catch {
            /* storage unavailable — the notice simply reappears next visit */
          }
        }}
      >
        <X className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}
