import type {
  AnswerRun,
  AssignedMetadata,
  Chunk,
  ChunkMetadata,
  ChunkSet,
  ChunkingConfig,
  DocumentRef,
  EvaluationCase,
  EvaluationRun,
  ExecutionTrace,
  Experiment,
  ExperimentConfig,
  ExperimentSummary,
  ParseInput,
  ParsedDocument,
  RetrievalRun,
  TraceStage,
  VectorRecord,
  VectorStore,
} from '@/core/types';
import { experimentId } from '@/core/util/ids';
import { deepMerge, deepClone, type DeepPartial } from '@/core/util/deep';
import { estimateTokens } from '@/core/util/tokens';
import { parseFile } from '@/core/document';
import { chunkDocuments } from '@/core/chunking';
import { flattenMetadata } from '@/core/metadata';
import { runRetrieval, runAnswer } from '@/core/retrieval';
import { runEvaluation } from '@/core/evaluation';
import { TraceRecorder } from '@/core/trace';
import { DEMO_DOCUMENTS, DEMO_EVALUATION_CASES } from '@/core/demo';
import { InMemoryVectorStore, IN_MEMORY_STORE_ID } from '@/providers/vectorstores';
import type { ProviderEnv } from '@/providers/env';
import { serverResolvers, type ProviderResolvers } from '@/providers/resolve';
import { defaultExperimentConfig, invalidationFor } from './config';

export interface EngineCreateOptions {
  source: 'demo' | 'upload';
  label?: string;
  ttlMinutes?: number;
  env?: ProviderEnv;
  execution?: 'local' | 'server';
  config?: ExperimentConfig;
  /**
   * How provider ids become provider instances. Defaults to the server
   * resolvers; the browser passes resolvers that proxy external providers
   * through RAGLab's own API so credentials never reach the client.
   */
  resolvers?: ProviderResolvers;
}

export type StageListener = (stage: TraceStage, message: string, progress?: number) => void;

const EMBED_BATCH = 64;

/**
 * The ephemeral RAG engine. One instance owns everything derived from one
 * experiment's uploads — parsed documents, chunks, vectors — and `destroy()`
 * releases all of it.
 *
 * Deliberately isomorphic: the same class runs in the browser (the default,
 * where no document text ever leaves the device) and inside a route handler
 * (required when an external provider holds the API key). Nothing here touches
 * the filesystem or any Node-only global.
 */
export class RagEngine {
  readonly experiment: Experiment;

  private docs: ParsedDocument[] = [];
  private chunks: ChunkSet | null = null;
  private store: VectorStore;
  private env: ProviderEnv;
  private resolvers: ProviderResolvers;
  private recorder: TraceRecorder;
  private indexedDimensions = 0;
  private indexedFingerprint = '';
  private destroyed = false;

  /** Per-chunk metadata edits made in the Chunk Inspector, re-applied on every rechunk. */
  private metadataOverrides = new Map<string, Partial<ChunkMetadata>>();

  lastRetrieval: RetrievalRun | null = null;
  lastAnswer: AnswerRun | null = null;
  evaluations: EvaluationRun[] = [];
  onStage: StageListener | null = null;

  private constructor(experiment: Experiment, env: ProviderEnv, resolvers?: ProviderResolvers) {
    this.experiment = experiment;
    this.env = env;
    this.resolvers = resolvers ?? serverResolvers(env);
    this.recorder = new TraceRecorder(experiment.id);
    this.store = this.createStore(experiment.config.providers.vectorStore);
  }

  static create(opts: EngineCreateOptions): RagEngine {
    const now = Date.now();
    const ttlMinutes = opts.ttlMinutes ?? 60;
    const id = experimentId();
    const experiment: Experiment = {
      id,
      label: opts.label ?? (opts.source === 'demo' ? 'Demo experiment' : 'New experiment'),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMinutes * 60_000).toISOString(),
      ttlMinutes,
      source: opts.source,
      execution: opts.execution ?? 'local',
      status: 'draft',
      config: opts.config ? deepClone(opts.config) : defaultExperimentConfig(),
      documents: [],
      evaluationCases: opts.source === 'demo' ? deepClone(DEMO_EVALUATION_CASES) : [],
      counts: { documents: 0, blocks: 0, sections: 0, chunks: 0, vectors: 0 },
    };
    return new RagEngine(experiment, opts.env ?? {}, opts.resolvers);
  }

  // -------------------------------------------------------------------------
  // Providers
  // -------------------------------------------------------------------------

  /**
   * In-memory stores are instantiated per engine rather than shared. That makes
   * `destroy()` genuinely complete: there is no other reference to the vectors,
   * so they become unreachable the moment the engine is dropped. External
   * stores are resolved through the registry because they are remote anyway.
   */
  /**
   * Replace the provider resolvers on a live experiment.
   *
   * Every provider is resolved lazily, per call, so swapping these takes effect
   * on the next embed/search/answer without rebuilding the experiment or
   * discarding its vectors. This is what lets an API key entered halfway
   * through a session apply to the very next question instead of only to
   * experiments created afterwards.
   */
  setResolvers(resolvers: ProviderResolvers): void {
    this.assertLive();
    this.resolvers = resolvers;
  }

  private createStore(id: string): VectorStore {
    if (id === IN_MEMORY_STORE_ID) return new InMemoryVectorStore();
    return this.resolvers.vectorStore(id);
  }

  private get embeddingProvider() {
    return this.resolvers.embedding(this.experiment.config.providers.embedding);
  }

  private get llmProvider() {
    return this.resolvers.llm(this.experiment.config.providers.llm);
  }

  private get rerankerProvider() {
    return this.resolvers.reranker(this.experiment.config.providers.reranker);
  }

  private stage(stage: TraceStage, message: string, progress?: number) {
    this.onStage?.(stage, message, progress);
  }

  private assertLive() {
    if (this.destroyed) throw new Error('This experiment has been deleted.');
    if (this.isExpired()) throw new Error('This experiment has expired. Start a new one.');
  }

  // -------------------------------------------------------------------------
  // Documents
  // -------------------------------------------------------------------------

  async addDocument(input: ParseInput): Promise<DocumentRef> {
    this.assertLive();
    const end = this.recorder.mark('parse', `Parse ${input.fileName}`, { fileName: input.fileName });
    this.stage('parse', `Parsing ${input.fileName}…`);

    const doc = await parseFile({
      ...input,
      assigned: { ...this.experiment.config.assignedMetadata, ...(input.assigned ?? {}) },
    });
    end();

    this.docs.push(doc);
    doc.diagnostics.forEach((d) => this.recorder.warn(d));

    const ref: DocumentRef = {
      id: doc.id,
      name: doc.name,
      format: doc.format,
      sizeBytes: doc.sizeBytes,
      pages: doc.stats.pages,
      blocks: doc.stats.blocks,
      sections: doc.stats.sections,
      characters: doc.stats.characters,
      estimatedTokens: doc.stats.estimatedTokens,
      addedAt: doc.parsedAt,
      structureConfidence: doc.inferred.structureConfidence,
      hasEmbeddedText: doc.extracted.hasEmbeddedText,
    };
    this.experiment.documents.push(ref);
    this.refreshCounts();
    this.experiment.status = 'parsed';
    this.invalidateChunks();
    return ref;
  }

  async loadDemo(): Promise<void> {
    this.assertLive();
    const encoder = new TextEncoder();
    for (const demo of DEMO_DOCUMENTS) {
      await this.addDocument({
        fileName: `${demo.name}.md`,
        mimeType: 'text/markdown',
        bytes: encoder.encode(demo.content),
        assigned: demo.assigned,
      });
    }
    this.experiment.evaluationCases = deepClone(DEMO_EVALUATION_CASES);
  }

  removeDocument(id: string): void {
    this.docs = this.docs.filter((d) => d.id !== id);
    this.experiment.documents = this.experiment.documents.filter((d) => d.id !== id);
    this.refreshCounts();
    this.invalidateChunks();
  }

  // -------------------------------------------------------------------------
  // Chunking
  // -------------------------------------------------------------------------

  async rechunk(config?: ChunkingConfig): Promise<ChunkSet> {
    this.assertLive();
    if (config) this.experiment.config.chunking = deepClone(config);
    if (this.docs.length === 0) {
      this.chunks = null;
      this.refreshCounts();
      throw new Error('Add a document before chunking.');
    }

    const end = this.recorder.mark('chunk', 'Chunk documents', {
      strategy: this.experiment.config.chunking.strategy,
      chunkSize: this.experiment.config.chunking.chunkSize,
    });
    this.stage('chunk', 'Chunking documents…');

    const set = chunkDocuments(this.docs, this.experiment.config.chunking);
    end();

    // Metadata the user edited by hand survives re-chunking where the chunk id
    // is stable (same strategy + size). When ids change the override is dropped
    // rather than silently mis-applied to a different span of text.
    set.chunks.forEach((c) => {
      const override = this.metadataOverrides.get(c.id);
      if (override) {
        c.metadata = { ...c.metadata, ...override };
        Object.keys(override).forEach((k) => {
          c.metadataProvenance[k] = 'assigned';
        });
      }
    });

    set.diagnostics.forEach((d) => this.recorder.warn(d));
    this.chunks = set;
    this.experiment.status = 'chunked';
    this.refreshCounts();
    this.invalidateVectors();
    return set;
  }

  setMetadataOverride(chunkId: string, patch: Partial<ChunkMetadata>): void {
    const existing = this.metadataOverrides.get(chunkId) ?? {};
    const merged = { ...existing, ...patch };
    this.metadataOverrides.set(chunkId, merged);
    const chunk = this.chunks?.chunks.find((c) => c.id === chunkId);
    if (chunk) {
      chunk.metadata = { ...chunk.metadata, ...patch };
      Object.keys(patch).forEach((k) => {
        chunk.metadataProvenance[k] = 'assigned';
      });
    }
    // Edited metadata is part of the indexed payload, so the index is stale.
    this.invalidateVectors();
  }

  clearMetadataOverrides(): void {
    this.metadataOverrides.clear();
  }

  // -------------------------------------------------------------------------
  // Indexing
  // -------------------------------------------------------------------------

  /** Identifies the exact (chunks + embedding provider) pair currently indexed. */
  private fingerprint(): string {
    const c = this.experiment.config;
    return [
      c.providers.embedding,
      c.providers.vectorStore,
      c.chunking.strategy,
      c.chunking.chunkSize,
      c.chunking.chunkOverlap,
      c.chunking.unit,
      this.chunks?.chunks.length ?? 0,
      this.metadataOverrides.size,
    ].join('|');
  }

  get isIndexed(): boolean {
    return this.indexedFingerprint !== '' && this.indexedFingerprint === this.fingerprint();
  }

  /**
   * True when the displayed run was produced by a configuration that no longer
   * matches the current one. The run carries its own config snapshot, so this
   * is a comparison rather than a guess.
   */
  get retrievalIsStale(): boolean {
    if (!this.lastRetrieval) return false;
    const now = this.experiment.config;
    return (
      JSON.stringify(this.lastRetrieval.config) !== JSON.stringify(now.retrieval) ||
      this.lastRetrieval.embeddingProviderId !== now.providers.embedding ||
      !this.isIndexed
    );
  }

  /**
   * Every vector currently held in this experiment's namespace, or null when
   * the configured store cannot enumerate itself — a remote index is queried,
   * not listed.
   *
   * The embedding is the lookup key the entire pipeline turns on, so it is
   * inspectable on its own terms: no query, no reranker and no LLM key are
   * required to look at what was actually indexed.
   */
  async listVectors(): Promise<VectorRecord[] | null> {
    this.assertLive();
    if (!this.store.listAll) return null;
    return this.store.listAll(this.experiment.id);
  }

  async index(): Promise<{ vectors: number; dimensions: number }> {
    this.assertLive();
    if (!this.chunks) await this.rechunk();
    const chunks = this.chunks?.chunks ?? [];
    if (chunks.length === 0) throw new Error('Nothing to index — chunking produced no chunks.');

    const embedder = this.embeddingProvider;
    const end = this.recorder.mark('embed', `Embed ${chunks.length} chunks`, {
      provider: embedder.descriptor.id,
      count: chunks.length,
    });

    // A namespace is never partially rebuilt: stale vectors from a previous
    // configuration would silently pollute every subsequent search.
    await this.store.deleteNamespace(this.experiment.id);

    const records: VectorRecord[] = [];
    for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
      const batch = chunks.slice(i, i + EMBED_BATCH);
      this.stage('embed', `Embedding chunks ${i + 1}–${Math.min(i + EMBED_BATCH, chunks.length)} of ${chunks.length}…`, (i + batch.length) / chunks.length);
      const vectors = await embedder.embedBatch(batch.map((c) => c.text));
      batch.forEach((c, j) => {
        records.push({
          id: c.id,
          values: vectors[j],
          metadata: flattenMetadata(c.metadata),
          text: c.text,
        });
      });
    }
    end();

    const indexEnd = this.recorder.mark('index', `Index ${records.length} vectors`, {
      store: this.store.descriptor.id,
      namespace: this.experiment.id,
    });
    this.stage('index', `Indexing ${records.length} vectors…`);
    await this.store.upsert(this.experiment.id, records);
    indexEnd();

    this.indexedDimensions = records[0]?.values.length ?? embedder.dimensions;
    this.indexedFingerprint = this.fingerprint();
    this.experiment.status = 'indexed';
    this.refreshCounts();
    return { vectors: records.length, dimensions: this.indexedDimensions };
  }

  private async ensureIndexed(): Promise<void> {
    if (!this.chunks) await this.rechunk();
    if (!this.isIndexed) await this.index();
  }

  // -------------------------------------------------------------------------
  // Retrieval and answering
  // -------------------------------------------------------------------------

  private retrievalDeps() {
    return {
      embedding: this.embeddingProvider,
      store: this.store,
      reranker: this.experiment.config.retrieval.rerankEnabled ? this.rerankerProvider : undefined,
    };
  }

  async retrieve(query: string): Promise<RetrievalRun> {
    this.assertLive();
    await this.ensureIndexed();
    this.stage('search', 'Retrieving…');
    const run = await runRetrieval({
      query,
      chunks: this.chunks?.chunks ?? [],
      namespace: this.experiment.id,
      config: this.experiment.config.retrieval,
      contextTemplate: this.experiment.config.context,
      deps: this.retrievalDeps(),
      onEvent: (e) => this.recorder.event(e.stage, e.label, e.durationMs, e.detail, e.status),
    });
    run.diagnostics.forEach((d) => this.recorder.warn(d));
    this.lastRetrieval = run;
    return run;
  }

  async answer(query: string, signal?: AbortSignal): Promise<AnswerRun> {
    this.assertLive();
    await this.ensureIndexed();
    this.stage('llm', 'Generating answer…');
    const run = await runAnswer({
      query,
      chunks: this.chunks?.chunks ?? [],
      namespace: this.experiment.id,
      config: this.experiment.config.retrieval,
      contextTemplate: this.experiment.config.context,
      deps: { ...this.retrievalDeps(), llm: this.llmProvider },
      signal,
    });
    run.diagnostics.forEach((d) => this.recorder.warn(d));
    this.lastRetrieval = run.retrieval;
    this.lastAnswer = run;
    return run;
  }

  // -------------------------------------------------------------------------
  // Evaluation
  // -------------------------------------------------------------------------

  async evaluate(cases?: EvaluationCase[]): Promise<EvaluationRun> {
    this.assertLive();
    await this.ensureIndexed();
    const set = cases ?? this.experiment.evaluationCases;
    if (set.length === 0) throw new Error('Add at least one evaluation case first.');

    const run = await runEvaluation({
      experiment: this.experiment,
      cases: set,
      chunks: this.chunks?.chunks ?? [],
      namespace: this.experiment.id,
      deps: { ...this.retrievalDeps(), llm: this.llmProvider },
      onProgress: (done, total) => this.stage('evaluate', `Evaluating case ${done} of ${total}…`, done / total),
    });
    this.evaluations.push(run);
    this.experiment.lastEvaluationRunId = run.id;
    return run;
  }

  setEvaluationCases(cases: EvaluationCase[]): void {
    this.experiment.evaluationCases = deepClone(cases);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async updateConfig(patch: DeepPartial<ExperimentConfig>): Promise<void> {
    this.assertLive();
    const prev = deepClone(this.experiment.config);
    const next = deepMerge(prev, patch);
    this.experiment.config = next;
    const invalidation = invalidationFor(prev, next);
    if (invalidation.chunks) this.invalidateChunks();
    else if (invalidation.vectors) this.invalidateVectors();
    // The previous run is deliberately NOT discarded. Clearing it would empty
    // the inspector the moment a slider moves, which is exactly when the user
    // wants to see the old result next to the new configuration. It is marked
    // stale instead — see `retrievalIsStale`.
    if (prev.providers.vectorStore !== next.providers.vectorStore) {
      await this.store.deleteNamespace(this.experiment.id).catch(() => undefined);
      this.store = this.createStore(next.providers.vectorStore);
    }
  }

  /**
   * Clones the configuration and the already-parsed documents into a fresh
   * experiment with its own namespace and TTL. Re-parsing is skipped because
   * parsing is deterministic — but chunking and indexing are NOT carried over,
   * since the whole point of cloning is to change them.
   */
  async clone(overrides?: DeepPartial<ExperimentConfig>, label?: string): Promise<RagEngine> {
    this.assertLive();
    const config = overrides ? deepMerge(deepClone(this.experiment.config), overrides) : deepClone(this.experiment.config);
    const next = RagEngine.create({
      source: this.experiment.source,
      label: label ?? `${this.experiment.label} (clone)`,
      ttlMinutes: this.experiment.ttlMinutes,
      env: this.env,
      execution: this.experiment.execution,
      config,
      resolvers: this.resolvers,
    });
    next.experiment.clonedFrom = this.experiment.id;
    next.docs = this.docs.map((d) => deepClone(d));
    next.experiment.documents = deepClone(this.experiment.documents);
    next.experiment.evaluationCases = deepClone(this.experiment.evaluationCases);
    next.experiment.status = next.docs.length > 0 ? 'parsed' : 'draft';
    next.refreshCounts();
    return next;
  }

  isExpired(): boolean {
    return Date.now() >= new Date(this.experiment.expiresAt).getTime();
  }

  msRemaining(): number {
    return Math.max(0, new Date(this.experiment.expiresAt).getTime() - Date.now());
  }

  extendTtl(minutes: number): void {
    const base = Math.max(Date.now(), new Date(this.experiment.expiresAt).getTime());
    this.experiment.expiresAt = new Date(base + minutes * 60_000).toISOString();
    this.experiment.ttlMinutes += minutes;
  }

  /**
   * Deletes every artefact derived from the upload. Called both by the
   * "Delete Experiment Now" button and by TTL expiry — the two paths are
   * identical on purpose, so the automatic path cannot drift from the tested one.
   */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    const end = this.recorder.mark('cleanup', 'Delete experiment data', { namespace: this.experiment.id });
    try {
      await this.store.deleteNamespace(this.experiment.id);
    } catch {
      // A remote store that is already gone, or unreachable, must not prevent
      // local state from being cleared.
    }
    end();
    this.docs = [];
    this.chunks = null;
    this.metadataOverrides.clear();
    this.lastRetrieval = null;
    this.lastAnswer = null;
    this.evaluations = [];
    this.indexedFingerprint = '';
    this.indexedDimensions = 0;
    this.experiment.documents = [];
    this.experiment.counts = { documents: 0, blocks: 0, sections: 0, chunks: 0, vectors: 0 };
    this.experiment.status = 'expired';
    this.destroyed = true;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  // -------------------------------------------------------------------------
  // Accessors
  // -------------------------------------------------------------------------

  get documents(): ParsedDocument[] {
    return this.docs;
  }

  get chunkSet(): ChunkSet | null {
    return this.chunks;
  }

  get chunkList(): Chunk[] {
    return this.chunks?.chunks ?? [];
  }

  get trace(): ExecutionTrace {
    return this.recorder.snapshot();
  }

  get summary(): ExperimentSummary {
    return {
      id: this.experiment.id,
      label: this.experiment.label,
      createdAt: this.experiment.createdAt,
      expiresAt: this.experiment.expiresAt,
      status: this.experiment.status,
      source: this.experiment.source,
      documents: this.experiment.counts.documents,
      chunks: this.experiment.counts.chunks,
      vectors: this.experiment.counts.vectors,
      clonedFrom: this.experiment.clonedFrom,
    };
  }

  get assignedMetadata(): AssignedMetadata {
    return this.experiment.config.assignedMetadata;
  }

  private invalidateChunks() {
    this.chunks = null;
    this.invalidateVectors();
  }

  private invalidateVectors() {
    this.indexedFingerprint = '';
    this.experiment.counts.vectors = 0;
    if (this.experiment.status === 'indexed') {
      this.experiment.status = this.chunks ? 'chunked' : 'parsed';
    }
  }

  private refreshCounts() {
    this.experiment.counts = {
      documents: this.docs.length,
      blocks: this.docs.reduce((a, d) => a + d.blocks.length, 0),
      sections: this.docs.reduce((a, d) => a + d.stats.sections, 0),
      chunks: this.chunks?.chunks.length ?? 0,
      vectors: this.isIndexed ? (this.chunks?.chunks.length ?? 0) : 0,
    };
  }

  /** Rough in-memory footprint, shown in the UI so ephemerality feels concrete. */
  get approximateBytes(): number {
    const docBytes = this.docs.reduce((a, d) => a + d.text.length * 2, 0);
    const chunkBytes = (this.chunks?.chunks ?? []).reduce((a, c) => a + c.text.length * 2, 0);
    const vectorBytes = this.experiment.counts.vectors * this.indexedDimensions * 8;
    return docBytes + chunkBytes + vectorBytes;
  }

  get approximateTokens(): number {
    return this.docs.reduce((a, d) => a + estimateTokens(d.text), 0);
  }
}
