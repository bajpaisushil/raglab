import type { Metadata } from 'next';
import './globals.css';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ToastProvider } from '@/components/ui/toast';
import { ExperimentProvider } from '@/components/lab/experiment-context';
import { AppShell } from '@/components/lab/app-shell';

export const metadata: Metadata = {
  title: 'RAGLab — RAG experimentation laboratory',
  description:
    'Inspect, test and optimise a RAG pipeline: parsing, chunking, metadata, retrieval, context construction, answers and evaluation.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/*
          Applied before paint so the instrument-panel theme does not flash.
          Kept inline and dependency-free on purpose.
        */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem('raglab-theme');var d=window.matchMedia('(prefers-color-scheme: dark)').matches;if(t==='dark'||(!t&&d))document.documentElement.classList.add('dark');}catch(e){}})();`,
          }}
        />
      </head>
      <body className="min-h-screen bg-background font-sans antialiased">
        <TooltipProvider delayDuration={200}>
          <ToastProvider>
            <ExperimentProvider>
              <AppShell>{children}</AppShell>
            </ExperimentProvider>
          </ToastProvider>
        </TooltipProvider>
      </body>
    </html>
  );
}
