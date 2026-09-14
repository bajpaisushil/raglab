'use client';

import * as React from 'react';
import type {
  AnswerRun,
  AssignedMetadata,
  ChunkMetadata,
  ChunkSet,
  EvaluationCase,
  EvaluationRun,
  ExecutionTrace,
  Experiment,
  ExperimentConfig,
  ExperimentSummary,
  ParsedDocument,
  RetrievalRun,
  TraceStage,
} from '@/core/types';
import type { DeepPartial } from '@/core/util/deep';
import { RagEngine, experimentRegistry } from '@/core/experiments';
import { clientResolvers, type ProviderCatalog } from '@/providers/resolve';
import { LIMITS_CLIENT } from '@/lib/client-limits';

export interface BusyState {
  parsing: boolean;
  chunking: boolean;
  indexing: boolean;
  retrieving: boolean;
  answering: boolean;
  evaluating: boolean;
  any: boolean;
}

const IDLE: BusyState = {
  parsing: false,
  chunking: false,
  indexing: false,
  retrieving: false,
  answering: false,
  evaluating: false,
  any: false,
};

export interface ExperimentContextValue {
  engine: RagEngine | null;
  experiment: Experiment | null;
  experiments: ExperimentSummary[];
  documents: ParsedDocument[];
  chunkSet: ChunkSet | null;
  retrieval: RetrievalRun | null;
  /** True when `retrieval` was produced by a configuration that has since changed. */
  retrievalIsStale: boolean;
  answer: AnswerRun | null;
  evaluations: EvaluationRun[];
  /** Evaluation runs from every experiment in this session, for comparison. */
  allEvaluations: EvaluationRun[];
  trace: ExecutionTrace | null;
  catalog: ProviderCatalog | null;
  busy: BusyState;
  status: string | null;
  progress: number | null;
  error: string | null;
  /** Ticks once a second so TTL countdowns stay live. */
  now: number;

  startDemo(): Promise<void>;
  startBlank(): Promise<void>;
  uploadFiles(files: File[], assigned?: AssignedMetadata): Promise<void>;
  removeDocument(id: string): void;
  updateConfig(patch: DeepPartial<ExperimentConfig>): Promise<void>;
  rechunk(): Promise<void>;
  buildIndex(): Promise<void>;
  runRetrieval(query: string): Promise<void>;
  runAnswer(query: string): Promise<void>;
  runEvaluation(cases?: EvaluationCase[]): Promise<void>;
  setEvaluationCases(cases: EvaluationCase[]): void;
  setMetadataOverride(chunkId: string, patch: Partial<ChunkMetadata>): void;
  cloneExperiment(overrides?: DeepPartial<ExperimentConfig>, label?: string): Promise<void>;
  switchExperiment(id: string): void;
  deleteExperiment(id?: string): Promise<void>;
  extendTtl(minutes: number): void;
  clearError(): void;
}

const Ctx = React.createContext<ExperimentContextValue | null>(null);

export function useExperiment(): ExperimentContextValue {
  const value = React.useContext(Ctx);
  if (!value) throw new Error('useExperiment must be used inside <ExperimentProvider>.');
  return value;
}

export function ExperimentProvider({ children }: { children: React.ReactNode }) {
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const [version, setVersion] = React.useState(0);
  const [busy, setBusy] = React.useState<BusyState>(IDLE);
  const [status, setStatus] = React.useState<string | null>(null);
  const [progress, setProgress] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [catalog, setCatalog] = React.useState<ProviderCatalog | null>(null);
  const [now, setNow] = React.useState(() => Date.now());

  const bump = React.useCallback(() => setVersion((v) => v + 1), []);

  // Provider availability is a server fact (it depends on which keys exist), so
  // it is fetched rather than assumed. A failure here is non-fatal: RAGLab
  // falls back to the local-only catalog, which is the zero-cost default anyway.
  React.useEffect(() => {
    let cancelled = false;
    fetch('/api/providers')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`providers ${r.status}`))))
      .then((c: ProviderCatalog) => {
        if (!cancelled) setCatalog(c);
      })
      .catch(() => {
        if (!cancelled) setCatalog({ embeddings: [], vectorStores: [], llms: [], rerankers: [], fullyLocal: true });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  React.useEffect(() => {
    const stop = experimentRegistry.startSweeper(15_000);
    const unsub = experimentRegistry.subscribe(bump);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      stop();
      unsub();
      clearInterval(tick);
    };
  }, [bump]);

  // Releasing memory when the tab goes away is part of the ephemerality
  // promise, not an optimisation.
  React.useEffect(() => {
    const onUnload = () => void experimentRegistry.destroyAll();
    window.addEventListener('pagehide', onUnload);
    return () => window.removeEventListener('pagehide', onUnload);
  }, []);

  const engine = React.useMemo(() => {
    void version;
    return activeId ? (experimentRegistry.get(activeId) ?? null) : null;
  }, [activeId, version]);

  // An experiment that expires while being viewed must disappear from the UI,
  // not linger as a stale snapshot.
  React.useEffect(() => {
    if (activeId && !experimentRegistry.has(activeId)) setActiveId(null);
  }, [activeId, now]);

  const withBusy = React.useCallback(
    async (key: keyof Omit<BusyState, 'any'>, fn: () => Promise<void>) => {
      setBusy((b) => ({ ...b, [key]: true, any: true }));
      setError(null);
      try {
        await fn();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy((b) => {
          const next = { ...b, [key]: false };
          next.any = next.parsing || next.chunking || next.indexing || next.retrieving || next.answering || next.evaluating;
          return next;
        });
        setStatus(null);
        setProgress(null);
        bump();
      }
    },
    [bump],
  );

  const attachListener = React.useCallback((e: RagEngine) => {
    e.onStage = (_stage: TraceStage, message: string, p?: number) => {
      setStatus(message);
      setProgress(typeof p === 'number' ? p : null);
    };
    return e;
  }, []);

  const createEngine = React.useCallback(
    (source: 'demo' | 'upload', label?: string) => {
      const resolvers = catalog ? clientResolvers(catalog) : undefined;
      const e = RagEngine.create({
        source,
        label,
        ttlMinutes: LIMITS_CLIENT.ttlMinutes,
        execution: 'local',
        resolvers,
      });
      attachListener(e);
      experimentRegistry.register(e);
      setActiveId(e.experiment.id);
      return e;
    },
    [attachListener, catalog],
  );

  const startDemo = React.useCallback(
    () =>
      withBusy('parsing', async () => {
        const e = createEngine('demo', 'Demo — Northwind Robotics');
        await e.loadDemo();
        await e.rechunk();
        await e.index();
      }),
    [createEngine, withBusy],
  );

  const startBlank = React.useCallback(
    () =>
      withBusy('parsing', async () => {
        createEngine('upload', 'New experiment');
      }),
    [createEngine, withBusy],
  );

  const uploadFiles = React.useCallback(
    (files: File[], assigned?: AssignedMetadata) =>
      withBusy('parsing', async () => {
        let target = engine;
        if (!target || target.isDestroyed) target = createEngine('upload', files[0]?.name ?? 'New experiment');
        for (const file of files) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          await target.addDocument({ fileName: file.name, mimeType: file.type, bytes, assigned });
        }
        await target.rechunk();
        await target.index();
      }),
    [createEngine, engine, withBusy],
  );

  const removeDocument = React.useCallback(
    (id: string) => {
      engine?.removeDocument(id);
      bump();
    },
    [bump, engine],
  );

  const updateConfig = React.useCallback(
    (patch: DeepPartial<ExperimentConfig>) =>
      withBusy('chunking', async () => {
        if (!engine) return;
        await engine.updateConfig(patch);
        // A chunking change invalidates the chunk set; rebuild it immediately so
        // the inspector reflects the new setting instead of going blank.
        // Re-indexing stays lazy — it happens on the next query — because it is
        // the expensive half and nothing on screen depends on it until then.
        if (engine.documents.length > 0 && !engine.chunkSet) await engine.rechunk();
      }),
    [engine, withBusy],
  );

  const rechunk = React.useCallback(
    () =>
      withBusy('chunking', async () => {
        if (!engine) return;
        await engine.rechunk();
      }),
    [engine, withBusy],
  );

  const buildIndex = React.useCallback(
    () =>
      withBusy('indexing', async () => {
        if (!engine) return;
        await engine.index();
      }),
    [engine, withBusy],
  );

  const runRetrieval = React.useCallback(
    (query: string) =>
      withBusy('retrieving', async () => {
        if (!engine) throw new Error('Start an experiment first.');
        await engine.retrieve(query);
      }),
    [engine, withBusy],
  );

  const runAnswer = React.useCallback(
    (query: string) =>
      withBusy('answering', async () => {
        if (!engine) throw new Error('Start an experiment first.');
        await engine.answer(query);
      }),
    [engine, withBusy],
  );

  const runEvaluation = React.useCallback(
    (cases?: EvaluationCase[]) =>
      withBusy('evaluating', async () => {
        if (!engine) throw new Error('Start an experiment first.');
        await engine.evaluate(cases);
      }),
    [engine, withBusy],
  );

  const setEvaluationCases = React.useCallback(
    (cases: EvaluationCase[]) => {
      engine?.setEvaluationCases(cases);
      bump();
    },
    [bump, engine],
  );

  const setMetadataOverride = React.useCallback(
    (chunkId: string, patch: Partial<ChunkMetadata>) => {
      engine?.setMetadataOverride(chunkId, patch);
      bump();
    },
    [bump, engine],
  );

  const cloneExperiment = React.useCallback(
    (overrides?: DeepPartial<ExperimentConfig>, label?: string) =>
      withBusy('chunking', async () => {
        if (!engine) throw new Error('Start an experiment first.');
        const next = await engine.clone(overrides, label);
        attachListener(next);
        experimentRegistry.register(next);
        setActiveId(next.experiment.id);
        await next.rechunk();
        await next.index();
      }),
    [attachListener, engine, withBusy],
  );

  const switchExperiment = React.useCallback((id: string) => {
    setActiveId(id);
  }, []);

  const deleteExperiment = React.useCallback(
    async (id?: string) => {
      const target = id ?? activeId;
      if (!target) return;
      await experimentRegistry.remove(target);
      if (target === activeId) {
        const next = experimentRegistry.list()[0];
        setActiveId(next ? next.experiment.id : null);
      }
      bump();
    },
    [activeId, bump],
  );

  const extendTtl = React.useCallback(
    (minutes: number) => {
      engine?.extendTtl(minutes);
      bump();
    },
    [bump, engine],
  );

  const value = React.useMemo<ExperimentContextValue>(() => {
    void version;
    const list = experimentRegistry.list();
    return {
      engine,
      experiment: engine?.experiment ?? null,
      experiments: list.map((e) => e.summary),
      documents: engine?.documents ?? [],
      chunkSet: engine?.chunkSet ?? null,
      retrieval: engine?.lastRetrieval ?? null,
      retrievalIsStale: engine?.retrievalIsStale ?? false,
      answer: engine?.lastAnswer ?? null,
      evaluations: engine?.evaluations ?? [],
      allEvaluations: list.flatMap((e) => e.evaluations),
      trace: engine?.trace ?? null,
      catalog,
      busy,
      status,
      progress,
      error,
      now,
      startDemo,
      startBlank,
      uploadFiles,
      removeDocument,
      updateConfig,
      rechunk,
      buildIndex,
      runRetrieval,
      runAnswer,
      runEvaluation,
      setEvaluationCases,
      setMetadataOverride,
      cloneExperiment,
      switchExperiment,
      deleteExperiment,
      extendTtl,
      clearError: () => setError(null),
    };
  }, [
    version,
    engine,
    catalog,
    busy,
    status,
    progress,
    error,
    now,
    startDemo,
    startBlank,
    uploadFiles,
    removeDocument,
    updateConfig,
    rechunk,
    buildIndex,
    runRetrieval,
    runAnswer,
    runEvaluation,
    setEvaluationCases,
    setMetadataOverride,
    cloneExperiment,
    switchExperiment,
    deleteExperiment,
    extendTtl,
  ]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
