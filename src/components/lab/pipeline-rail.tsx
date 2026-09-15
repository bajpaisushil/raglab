'use client';

import * as React from 'react';
import Link from 'next/link';
import { Check, Circle, Loader2 } from 'lucide-react';
import { useExperiment } from './experiment-context';
import { cn } from '@/lib/utils';

type StageState = 'done' | 'active' | 'pending';

interface Stage {
  id: string;
  label: string;
  href?: string;
  detail: string;
}

/**
 * The pipeline as a rail, because the product's whole thesis is that a RAG
 * pipeline is a sequence of lossy stages and you should be able to see where
 * you are in it.
 */
export function PipelineRail({ className }: { className?: string }) {
  const { experiment, chunkSet, retrieval, answer, evaluations, busy } = useExperiment();

  const stages: (Stage & { state: StageState })[] = React.useMemo(() => {
    const docs = experiment?.counts.documents ?? 0;
    const chunks = chunkSet?.chunks.length ?? 0;
    const vectors = experiment?.counts.vectors ?? 0;
    const state = (done: boolean, active: boolean): StageState => (done ? 'done' : active ? 'active' : 'pending');
    return [
      {
        id: 'parse',
        label: 'Parse',
        href: '/document',
        detail: docs > 0 ? `${docs} document${docs === 1 ? '' : 's'}` : 'no documents',
        state: state(docs > 0, busy.parsing),
      },
      {
        id: 'chunk',
        label: 'Chunk',
        href: '/chunks',
        detail: chunks > 0 ? `${chunks} chunks` : 'not chunked',
        state: state(chunks > 0, busy.chunking),
      },
      {
        id: 'index',
        label: 'Index',
        href: '/vectors',
        detail: vectors > 0 ? `${vectors} vectors` : 'not indexed',
        state: state(vectors > 0, busy.indexing),
      },
      {
        id: 'retrieve',
        label: 'Retrieve',
        href: '/retrieval',
        detail: retrieval ? `${retrieval.results.length} results` : 'no query yet',
        state: state(!!retrieval, busy.retrieving),
      },
      {
        id: 'answer',
        label: 'Answer',
        href: '/retrieval',
        detail: answer ? (answer.abstained ? 'abstained' : 'answered') : 'no answer yet',
        state: state(!!answer, busy.answering),
      },
      {
        id: 'evaluate',
        label: 'Evaluate',
        href: '/evaluation',
        detail: evaluations.length > 0 ? `${evaluations.length} run${evaluations.length === 1 ? '' : 's'}` : 'not run',
        state: state(evaluations.length > 0, busy.evaluating),
      },
    ];
  }, [answer, busy, chunkSet, evaluations.length, experiment, retrieval]);

  return (
    <ol className={cn('flex flex-wrap items-stretch gap-1', className)}>
      {stages.map((stage, i) => {
        const Icon = stage.state === 'active' ? Loader2 : stage.state === 'done' ? Check : Circle;
        const body = (
          <div
            className={cn(
              'flex h-full min-w-[7rem] flex-1 flex-col gap-0.5 rounded-md border px-2.5 py-1.5 transition-colors',
              stage.state === 'done' && 'border-ok/30 bg-ok/5',
              stage.state === 'active' && 'border-primary/40 bg-primary/5',
              stage.state === 'pending' && 'border-border bg-surface',
              stage.href && 'hover:border-primary/50',
            )}
          >
            <div className="flex items-center gap-1.5">
              <Icon
                className={cn(
                  'h-3 w-3 shrink-0',
                  stage.state === 'done' && 'text-ok',
                  stage.state === 'active' && 'animate-spin text-primary',
                  stage.state === 'pending' && 'text-muted-foreground/50',
                )}
              />
              <span className="text-[11px] font-medium">
                {i + 1}. {stage.label}
              </span>
            </div>
            <span className="tabular truncate pl-[18px] text-[10px] text-muted-foreground">{stage.detail}</span>
          </div>
        );
        return (
          <li key={stage.id} className="flex min-w-[7rem] flex-1">
            {stage.href ? (
              <Link href={stage.href} className="flex w-full">
                {body}
              </Link>
            ) : (
              body
            )}
          </li>
        );
      })}
    </ol>
  );
}
