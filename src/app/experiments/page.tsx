'use client';

import * as React from 'react';
import Link from 'next/link';
import { Clock, Copy, GitBranch, Play, Trash2 } from 'lucide-react';
import { useExperiment } from '@/components/lab/experiment-context';
import { PageHeader } from '@/components/lab/page-header';
import { RunStatus } from '@/components/lab/run-status';
import { UploadPanel } from '@/components/lab/upload-panel';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { CodeBlock } from '@/components/ui/code-block';
import { formatNumber, remainingFrom, cn } from '@/lib/utils';

export default function ExperimentsPage() {
  const { experiments, experiment, switchExperiment, deleteExperiment, cloneExperiment, startDemo, now, busy } =
    useExperiment();

  return (
    <div className="space-y-4">
      <PageHeader
        title="Experiments"
        description="Everything currently held in memory for this browser tab. Each row is deleted when its timer runs out."
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void startDemo()} disabled={busy.any} className="gap-1.5">
              <Play className="h-3.5 w-3.5" />
              New demo
            </Button>
            {experiment && (
              <Button variant="outline" size="sm" onClick={() => void cloneExperiment()} disabled={busy.any} className="gap-1.5">
                <Copy className="h-3.5 w-3.5" />
                Clone current
              </Button>
            )}
          </>
        }
      />
      <RunStatus />

      {experiments.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>No experiments</CardTitle>
            <CardDescription>Start one to begin.</CardDescription>
          </CardHeader>
          <CardContent>
            <UploadPanel />
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Experiment</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Docs</TableHead>
                  <TableHead className="text-right">Chunks</TableHead>
                  <TableHead className="text-right">Vectors</TableHead>
                  <TableHead className="text-right">Expires</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {experiments.map((e) => {
                  const active = e.id === experiment?.id;
                  const msLeft = new Date(e.expiresAt).getTime() - now;
                  return (
                    <TableRow key={e.id} className={cn(active && 'bg-primary/5')}>
                      <TableCell>
                        <button
                          type="button"
                          onClick={() => switchExperiment(e.id)}
                          className="flex flex-col items-start text-left"
                        >
                          <span className="flex items-center gap-1.5 font-mono text-[11px] font-medium">
                            {e.id}
                            {active && <Badge variant="default">active</Badge>}
                          </span>
                          <span className="text-[10px] text-muted-foreground">{e.label}</span>
                          {e.clonedFrom && (
                            <span className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                              <GitBranch className="h-2.5 w-2.5" />
                              from {e.clonedFrom}
                            </span>
                          )}
                        </button>
                      </TableCell>
                      <TableCell>
                        <Badge variant={e.source === 'demo' ? 'accent' : 'outline'}>{e.source}</Badge>
                      </TableCell>
                      <TableCell>
                        <Badge variant={e.status === 'indexed' ? 'ok' : 'outline'}>{e.status}</Badge>
                      </TableCell>
                      <TableCell className="tabular text-right">{formatNumber(e.documents)}</TableCell>
                      <TableCell className="tabular text-right">{formatNumber(e.chunks)}</TableCell>
                      <TableCell className="tabular text-right">{formatNumber(e.vectors)}</TableCell>
                      <TableCell className="tabular text-right">
                        <span
                          className={cn(
                            'inline-flex items-center gap-1',
                            msLeft < 5 * 60_000 && 'text-destructive',
                          )}
                        >
                          <Clock className="h-3 w-3" />
                          {remainingFrom(e.expiresAt, now)}
                        </span>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Delete ${e.id}`}
                          disabled={busy.any}
                          onClick={() => void deleteExperiment(e.id)}
                          className="text-destructive hover:bg-destructive/10"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>What deletion actually does</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <CodeBlock copyable={false} maxHeight="none">
{`Delete Experiment Now  ─┐
                        ├─→  vector namespace deleted
TTL expiry  ────────────┘     parsed documents released
                              chunks released
                              embeddings released
                              trace and results cleared
                              experiment marked expired`}
          </CodeBlock>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Both paths run exactly the same code, so the automatic one cannot drift from the one you can test. Closing
            the tab releases everything too. RAGLab has no document database — there is nothing left behind to clean up
            later.
          </p>
          <Link href="/" className="inline-block text-[11px] text-primary hover:underline">
            Back to the workspace
          </Link>
        </CardContent>
      </Card>
    </div>
  );
}
