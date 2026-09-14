'use client';

import * as React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { CodeBlock } from '@/components/ui/code-block';

export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="mx-auto max-w-xl py-10">
      <Card>
        <CardContent className="space-y-3 py-6 text-center">
          <AlertTriangle className="mx-auto h-7 w-7 text-destructive" />
          <div className="space-y-1">
            <h2 className="text-sm font-semibold">Something in the pipeline failed</h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              The experiment itself is still held in memory. Retrying this view is usually enough; if it keeps failing,
              the message below says what broke.
            </p>
          </div>
          <CodeBlock label="error" copyable maxHeight="10rem">
            {error.message || 'Unknown error'}
          </CodeBlock>
          <Button onClick={reset} size="sm" className="gap-1.5">
            <RotateCcw className="h-3.5 w-3.5" />
            Try again
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
