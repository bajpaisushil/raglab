'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { FlaskConical, Menu, Moon, Sun, Trash2, X } from 'lucide-react';
import { NAV_ITEMS } from './nav-items';
import { PrivacyNotice } from './privacy-notice';
import { ExperimentChip } from './experiment-chip';
import { useExperiment } from './experiment-context';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

function ThemeToggle() {
  const [dark, setDark] = React.useState(false);

  React.useEffect(() => {
    setDark(document.documentElement.classList.contains('dark'));
  }, []);

  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle('dark', next);
    try {
      localStorage.setItem('raglab-theme', next ? 'dark' : 'light');
    } catch {
      /* non-fatal */
    }
  };

  return (
    <Button variant="ghost" size="icon-sm" onClick={toggle} aria-label="Toggle colour theme">
      {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
    </Button>
  );
}

function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav className="flex h-full flex-col gap-1 p-3">
      <div className="mb-3 flex items-center gap-2 px-2">
        <div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
          <FlaskConical className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <div className="text-sm font-semibold leading-tight">RAGLab</div>
          <div className="truncate text-[10px] text-muted-foreground">RAG experimentation lab</div>
        </div>
      </div>

      {NAV_ITEMS.map((item) => {
        const active = pathname === item.href;
        const Icon = item.icon;
        return (
          <Link
            key={item.href}
            href={item.href}
            onClick={onNavigate}
            title={item.description}
            className={cn(
              'group flex items-center gap-2.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors',
              active
                ? 'bg-primary/10 text-primary'
                : 'text-muted-foreground hover:bg-surface-2 hover:text-foreground',
            )}
          >
            <Icon className="h-4 w-4 shrink-0" />
            <span className="truncate">{item.label}</span>
            {item.step !== undefined && (
              <span
                className={cn(
                  'tabular ml-auto shrink-0 rounded px-1 text-[9px]',
                  active ? 'bg-primary/15 text-primary' : 'bg-surface-2 text-muted-foreground',
                )}
              >
                {item.step}
              </span>
            )}
          </Link>
        );
      })}

      <div className="mt-auto space-y-2 px-2 pt-4">
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          Ephemeral by design. Nothing you upload is kept after the experiment expires.
        </p>
      </div>
    </nav>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const [mobileOpen, setMobileOpen] = React.useState(false);
  const { experiment, deleteExperiment, busy } = useExperiment();

  return (
    <div className="flex min-h-screen">
      {/* Desktop sidebar */}
      <aside className="hidden w-56 shrink-0 border-r border-border bg-surface lg:block">
        <div className="sticky top-0 h-screen">
          <SidebarContent />
        </div>
      </aside>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            className="absolute inset-0 bg-black/60"
            onClick={() => setMobileOpen(false)}
            role="presentation"
          />
          <aside className="absolute left-0 top-0 h-full w-60 border-r border-border bg-surface shadow-xl">
            <div className="flex justify-end p-2">
              <Button variant="ghost" size="icon-sm" onClick={() => setMobileOpen(false)} aria-label="Close menu">
                <X className="h-4 w-4" />
              </Button>
            </div>
            <SidebarContent onNavigate={() => setMobileOpen(false)} />
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-40 border-b border-border bg-background/95 backdrop-blur">
          <div className="flex items-center gap-2 px-3 py-2">
            <Button
              variant="ghost"
              size="icon-sm"
              className="lg:hidden"
              onClick={() => setMobileOpen(true)}
              aria-label="Open menu"
            >
              <Menu className="h-4 w-4" />
            </Button>

            <ExperimentChip />

            <div className="ml-auto flex items-center gap-1.5">
              {experiment && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void deleteExperiment()}
                  disabled={busy.any}
                  className="gap-1.5 text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Delete Experiment Now</span>
                  <span className="sm:hidden">Delete</span>
                </Button>
              )}
              <ThemeToggle />
            </div>
          </div>
          <PrivacyNotice />
        </header>

        <main className="min-w-0 flex-1 px-3 py-4 sm:px-4">{children}</main>
      </div>
    </div>
  );
}
