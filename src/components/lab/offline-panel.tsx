'use client';

import * as React from 'react';
import { Check, Download, HardDriveDownload, WifiOff } from 'lucide-react';
import { useExperiment } from './experiment-context';
import { useToast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Label } from '@/components/ui/label';
import { InfoHint } from '@/components/ui/tooltip';
import { LOCAL_EMBEDDING_ID } from '@/providers/embeddings';

/** The `beforeinstallprompt` event, which TypeScript's DOM lib does not model. */
interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/**
 * Install and offline readiness.
 *
 * Running with the network off is the one privacy claim a user can check for
 * themselves rather than take on trust, so it is worth making easy to reach:
 * install the app, warm the model weights once, then disconnect and confirm the
 * whole pipeline still runs.
 */
export function OfflinePanel() {
  const { updateConfig, busy, experiment, localLLMReady, installAndUseLocalLLM } = useExperiment();
  const toast = useToast();
  const [installEvent, setInstallEvent] = React.useState<InstallPromptEvent | null>(null);
  const [installed, setInstalled] = React.useState(false);
  const [swReady, setSwReady] = React.useState(false);
  const [warming, setWarming] = React.useState(false);
  const [online, setOnline] = React.useState(true);

  React.useEffect(() => {
    setOnline(navigator.onLine);
    setInstalled(window.matchMedia('(display-mode: standalone)').matches);

    const onPrompt = (e: Event) => {
      // Chrome fires this instead of showing its own bar once we preventDefault;
      // holding the event lets the install offer live where it makes sense.
      e.preventDefault();
      setInstallEvent(e as InstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setInstallEvent(null);
    };
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);

    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js')
        .then(() => setSwReady(true))
        .catch(() => setSwReady(false));
    }

    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  const install = React.useCallback(async () => {
    if (!installEvent) return;
    await installEvent.prompt();
    const { outcome } = await installEvent.userChoice;
    setInstallEvent(null);
    if (outcome === 'accepted') toast.success('RAGLab installed', 'Launch it like any other app.');
  }, [installEvent, toast]);

  /**
   * Switching to the on-device embedder is what actually downloads and caches
   * its weights — there is no separate "prefetch" API, and doing it through the
   * real code path means what gets cached is exactly what will be used.
   */
  const warmModels = React.useCallback(async () => {
    setWarming(true);
    try {
      await updateConfig({ providers: { embedding: LOCAL_EMBEDDING_ID } });
      toast.success(
        'On-device embeddings enabled',
        'Weights are cached in this browser. You can now disconnect and the pipeline still runs.',
      );
    } finally {
      setWarming(false);
    }
  }, [toast, updateConfig]);

  const usingLocalModel = experiment?.config.providers.embedding === LOCAL_EMBEDDING_ID;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <WifiOff className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <Label className="flex-1">Run offline</Label>
        {!online && <Badge variant="ok">offline now</Badge>}
        <InfoHint>
          With the on-device providers selected, RAGLab needs no network at all. Disconnecting and watching it still
          parse, chunk, embed, retrieve and answer is the only proof that your documents are not being sent anywhere.
        </InfoHint>
      </div>

      <div className="space-y-1">
        <Row done={swReady} label="App cached for offline start" />
        <Row done={installed} label={installed ? 'Installed as an app' : 'Not installed'} />
        <Row done={usingLocalModel} label="On-device embedding model cached" />
        <Row done={localLLMReady} label="On-device answer model (Qwen2.5-0.5B) installed" />
      </div>

      <div className="flex flex-wrap gap-1.5">
        {!installed && installEvent && (
          <Button size="xs" onClick={() => void install()} className="gap-1">
            <Download className="h-3 w-3" />
            Install app
          </Button>
        )}
        {!usingLocalModel && (
          <Button
            size="xs"
            variant="outline"
            disabled={busy.any || warming || !experiment}
            onClick={() => void warmModels()}
            className="gap-1"
          >
            <HardDriveDownload className="h-3 w-3" />
            {warming ? 'Downloading…' : 'Embedding model (23 MB)'}
          </Button>
        )}
        {!localLLMReady && (
          <Button
            size="xs"
            variant="outline"
            disabled={busy.any || !experiment}
            onClick={() => void installAndUseLocalLLM(false)}
            className="gap-1"
          >
            <HardDriveDownload className="h-3 w-3" />
            Local answer model (~483 MB)
          </Button>
        )}
      </div>

      <p className="text-[10px] leading-relaxed text-muted-foreground">
        Hosted answer models (Claude, GPT, Gemini) always need the network and an active API quota. Everything else —
        parsing, chunking, embedding, search, reranking, the local Qwen2.5-0.5B model and the extractive answerer —
        runs here.
      </p>
    </div>
  );
}

function Row({ done, label }: { done: boolean; label: string }) {
  return (
    <div className="flex items-center gap-1.5 text-[11px]">
      {done ? (
        <Check className="h-3 w-3 shrink-0 text-ok" />
      ) : (
        <span className="h-3 w-3 shrink-0 rounded-full border border-border" />
      )}
      <span className={done ? '' : 'text-muted-foreground'}>{label}</span>
    </div>
  );
}
