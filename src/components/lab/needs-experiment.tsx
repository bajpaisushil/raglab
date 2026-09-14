'use client';

import * as React from 'react';
import { FlaskConical, Play } from 'lucide-react';
import { useExperiment } from './experiment-context';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Card } from '@/components/ui/card';

/**
 * Guard for the inspector pages. Rather than rendering an empty shell, it
 * explains which pipeline stage has not run yet and offers the one-click path.
 */
export function NeedsExperiment({ requires }: { requires: 'experiment' | 'chunks' | 'retrieval' | 'evaluation' }) {
  const { experiment, chunkSet, startDemo, busy } = useExperiment();

  const copy = {
    experiment: {
      title: 'No experiment yet',
      description:
        'Start an experiment to parse a document and work through the pipeline. The demo corpus needs no API key and runs entirely in your browser.',
    },
    chunks: {
      title: 'Nothing chunked yet',
      description: 'Add a document first — chunking runs over parsed documents.',
    },
    retrieval: {
      title: 'No query has been run',
      description: 'Ask a question on the Retrieval page to populate the inspector.',
    },
    evaluation: {
      title: 'No evaluation has been run',
      description: 'Run the evaluation set to see retrieval and answer metrics.',
    },
  }[requires];

  const showDemo = requires === 'experiment' || (!experiment && !chunkSet);

  return (
    <Card>
      <EmptyState
        icon={<FlaskConical className="h-7 w-7" />}
        title={copy.title}
        description={copy.description}
        action={
          showDemo ? (
            <Button onClick={() => void startDemo()} disabled={busy.any} className="gap-1.5">
              <Play className="h-3.5 w-3.5" />
              Load demo corpus
            </Button>
          ) : undefined
        }
      />
    </Card>
  );
}
