'use client';

import * as React from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Transient feedback for actions whose result is otherwise invisible.
 *
 * Deliberately not a replacement for the two surfaces that already exist: the
 * status bar owns *in-progress* state, and a failure that stops the pipeline
 * still stays on screen in the error banner so it can be read at leisure. A
 * toast is for the outcome of a discrete action — a file rejected, an index
 * built, a key saved — where the alternative is the UI silently doing nothing
 * visible and leaving the user to guess whether it worked.
 */

export type ToastVariant = 'success' | 'error' | 'warning' | 'info';

export interface ToastOptions {
  title: string;
  /** Optional second line. Keep it to one sentence — this is not a log. */
  description?: string;
  variant?: ToastVariant;
  /** Milliseconds before auto-dismiss. Errors default to staying put. */
  durationMs?: number;
}

interface ToastRecord extends Required<Omit<ToastOptions, 'description' | 'durationMs'>> {
  id: number;
  description?: string;
  durationMs: number | null;
}

interface ToastApi {
  toast(options: ToastOptions): void;
  success(title: string, description?: string): void;
  error(title: string, description?: string): void;
  warning(title: string, description?: string): void;
  info(title: string, description?: string): void;
  dismiss(id: number): void;
}

const ToastContext = React.createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const value = React.useContext(ToastContext);
  if (!value) throw new Error('useToast must be used inside <ToastProvider>.');
  return value;
}

/** Errors stay until dismissed: a message worth showing is worth reading. */
const DEFAULT_DURATION: Record<ToastVariant, number | null> = {
  success: 3500,
  info: 4000,
  warning: 6000,
  error: null,
};

/** More than a few at once is a log, not feedback. */
const MAX_VISIBLE = 4;

const ICONS: Record<ToastVariant, React.ComponentType<{ className?: string }>> = {
  success: CheckCircle2,
  error: XCircle,
  warning: AlertTriangle,
  info: Info,
};

const TONE: Record<ToastVariant, string> = {
  success: 'border-ok/40 bg-ok/5 text-ok',
  error: 'border-destructive/40 bg-destructive/5 text-destructive',
  warning: 'border-warn/40 bg-warn/5 text-warn',
  info: 'border-primary/40 bg-primary/5 text-primary',
};

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = React.useState<ToastRecord[]>([]);
  const nextId = React.useRef(1);

  const dismiss = React.useCallback((id: number) => {
    setItems((list) => list.filter((t) => t.id !== id));
  }, []);

  const toast = React.useCallback((options: ToastOptions) => {
    const variant = options.variant ?? 'info';
    const id = nextId.current++;
    const record: ToastRecord = {
      id,
      title: options.title,
      description: options.description,
      variant,
      durationMs: options.durationMs ?? DEFAULT_DURATION[variant],
    };
    setItems((list) => {
      // Identical back-to-back messages collapse instead of stacking: four
      // copies of "file too large" says nothing the first did not.
      const last = list[list.length - 1];
      if (last && last.title === record.title && last.description === record.description) return list;
      return [...list, record].slice(-MAX_VISIBLE);
    });
  }, []);

  const api = React.useMemo<ToastApi>(
    () => ({
      toast,
      dismiss,
      success: (title, description) => toast({ title, description, variant: 'success' }),
      error: (title, description) => toast({ title, description, variant: 'error' }),
      warning: (title, description) => toast({ title, description, variant: 'warning' }),
      info: (title, description) => toast({ title, description, variant: 'info' }),
    }),
    [dismiss, toast],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <ToastViewport items={items} onDismiss={dismiss} />
    </ToastContext.Provider>
  );
}

function ToastViewport({ items, onDismiss }: { items: ToastRecord[]; onDismiss: (id: number) => void }) {
  return (
    <div
      // `polite` so a success never interrupts a screen reader mid-sentence;
      // the errors that matter most are also rendered in the page's own banner.
      aria-live="polite"
      aria-atomic={false}
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[100] flex flex-col items-center gap-2 p-3 sm:inset-x-auto sm:right-0 sm:items-end"
    >
      {items.map((item) => (
        <ToastItem key={item.id} item={item} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

function ToastItem({ item, onDismiss }: { item: ToastRecord; onDismiss: (id: number) => void }) {
  const [paused, setPaused] = React.useState(false);
  const Icon = ICONS[item.variant];

  React.useEffect(() => {
    if (item.durationMs === null || paused) return;
    const t = setTimeout(() => onDismiss(item.id), item.durationMs);
    return () => clearTimeout(t);
  }, [item.durationMs, item.id, onDismiss, paused]);

  return (
    <div
      role={item.variant === 'error' ? 'alert' : 'status'}
      // Hovering holds it open: a message that vanishes while being read is
      // worse than one that never appeared.
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className={cn(
        'pointer-events-auto flex w-full max-w-sm items-start gap-2 rounded-lg border bg-card px-3 py-2 shadow-lift',
        'motion-safe:animate-fade-in',
        TONE[item.variant],
      )}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="text-[11px] font-medium leading-snug text-foreground">{item.title}</div>
        {item.description && (
          <div className="mt-0.5 text-[10px] leading-relaxed text-muted-foreground">{item.description}</div>
        )}
      </div>
      <button
        type="button"
        aria-label="Dismiss notification"
        onClick={() => onDismiss(item.id)}
        className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}
