'use client';

import * as React from 'react';
import { Check, Copy } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Monospace block used everywhere RAGLab shows a literal artefact — the
 * rendered LLM prompt, a chunk's exact text, a JSON payload. Content is always
 * rendered as text, never as HTML, because it can contain untrusted document
 * text.
 */
export function CodeBlock({
  children,
  className,
  maxHeight = '24rem',
  copyable = true,
  label,
  highlight,
}: {
  children: string;
  className?: string;
  maxHeight?: string;
  copyable?: boolean;
  label?: React.ReactNode;
  /** Terms to visually mark inside the text (case-insensitive, whole-word-ish). */
  highlight?: string[];
}) {
  const [copied, setCopied] = React.useState(false);

  const copy = React.useCallback(() => {
    void navigator.clipboard?.writeText(children).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    });
  }, [children]);

  const content = React.useMemo(() => {
    if (!highlight || highlight.length === 0) return children;
    const escaped = highlight
      .filter(Boolean)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .sort((a, b) => b.length - a.length);
    if (escaped.length === 0) return children;
    const re = new RegExp(`(${escaped.join('|')})`, 'gi');
    return children.split(re).map((part, i) =>
      i % 2 === 1 ? (
        <mark key={i} className="rounded-sm bg-primary/20 px-0.5 text-foreground">
          {part}
        </mark>
      ) : (
        <React.Fragment key={i}>{part}</React.Fragment>
      ),
    );
  }, [children, highlight]);

  return (
    <div className={cn('relative overflow-hidden rounded-md border border-border bg-surface-2', className)}>
      {(label || copyable) && (
        <div className="flex items-center justify-between gap-2 border-b border-border bg-surface px-2.5 py-1">
          <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{label}</span>
          {copyable && (
            <button
              type="button"
              onClick={copy}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
            >
              {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          )}
        </div>
      )}
      <pre
        className="scrollbar-thin overflow-auto px-3 py-2.5 font-mono text-[11.5px] leading-relaxed text-foreground"
        style={{ maxHeight }}
      >
        <code className="whitespace-pre-wrap break-words">{content}</code>
      </pre>
    </div>
  );
}
