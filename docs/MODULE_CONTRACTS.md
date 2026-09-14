# RAGLab internal module contracts

This file is the **frozen API surface** between RAGLab's modules. Modules are
implemented independently; they agree only on these signatures and on the types
in `src/core/types/`.

Rules that apply to every module:

1. `src/core/types/**` and `src/core/util/**` are **frozen**. Import them; do not edit them.
2. `src/core/**` must be **isomorphic** — it runs unchanged in the browser and in a
   Next.js route handler. No `fs`, `path`, `process`, `Buffer`, or Node-only globals.
   (`src/providers/**` may be environment-specific, but must guard its imports.)
3. No new npm dependencies. Available: `zod`, `unpdf`, `mammoth`, `recharts`,
   `lucide-react`, Radix UI, `clsx`, `tailwind-merge`, `class-variance-authority`.
4. Never log raw document text or API keys. Excerpts in diagnostics only, via `excerpt()`.
5. Every heuristic result carries a confidence and a detector name. Never claim certainty.
6. Export exactly the signatures below. Extra internal helpers are fine.

---

## `src/core/document/`

```ts
// structure.ts
export function inferStructure(
  blocks: DocumentBlock[],
  text: string,
): { sections: DocumentSection[]; inferred: InferredStructure; diagnostics: Diagnostic[] };

// Maps each block id to the id of the innermost section containing it.
export function assignBlockSections(
  blocks: DocumentBlock[],
  sections: DocumentSection[],
): Map<string, string>;

// Returns the breadcrumb path for a section id, outermost first.
export function sectionPathFor(sections: DocumentSection[], sectionId: string): string[];

// index.ts
export function detectFormat(fileName: string, mimeType: string): DocumentFormat | null;
export function parseFile(input: ParseInput): Promise<ParsedDocument>;
export { inferStructure, assignBlockSections, sectionPathFor } from './structure';
```

## `src/providers/parsers/`

```ts
// index.ts
export const PARSERS: DocumentParser[];                               // txt, md, pdf, docx
export function getParser(fileName: string, mimeType: string): DocumentParser | null;
export const SUPPORTED_EXTENSIONS: string[];                          // ['.pdf','.txt','.md','.markdown','.docx']
export const SUPPORTED_MIME_TYPES: string[];
```

Each parser is a `DocumentParser` producing `DocumentBlock[]` with **correct
`charStart`/`charEnd` offsets into the returned `ParsedDocument.text`**, then calls
`inferStructure` to populate `sections` and `inferred`.

## `src/core/chunking/`

```ts
// index.ts
export function chunkDocument(doc: ParsedDocument, config: ChunkingConfig): ChunkSet;
export function chunkDocuments(docs: ParsedDocument[], config: ChunkingConfig): ChunkSet;
export function computeChunkStats(chunks: Chunk[], config: ChunkingConfig): ChunkSetStats;
export function normalizeChunkingConfig(config: ChunkingConfig): { config: ChunkingConfig; diagnostics: Diagnostic[] };
export const STRATEGY_INFO: Record<ChunkingStrategy, {
  label: string; description: string; bestFor: string; tradeoff: string;
}>;
```

## `src/core/metadata/`

```ts
// index.ts
export function buildChunkMetadata(args: {
  doc: ParsedDocument;
  sectionId?: string;
  page?: number;
  pageEnd?: number;
  heading?: string;
}): { metadata: ChunkMetadata; provenance: MetadataProvenance };

export function flattenMetadata(m: ChunkMetadata): Record<string, unknown>;
export function unflattenMetadata(r: Record<string, unknown>): ChunkMetadata;

export function getMetadataField(m: ChunkMetadata, field: string): unknown;
export function matchesFilter(m: ChunkMetadata, filter: MetadataFilter): boolean;
export function applyFilter<T extends { metadata: ChunkMetadata }>(
  items: T[], filter: MetadataFilter, enabled: boolean,
): { kept: T[]; removed: T[] };

export function describeFilter(filter: MetadataFilter): string;   // "department = HR AND version = v3"
export function discoverFields(chunks: Chunk[]): {
  field: string; coverage: number; values: { value: string; count: number }[];
}[];
export function validateFilter(filter: MetadataFilter): Diagnostic[];
```

## `src/providers/embeddings/`

```ts
// index.ts
export const DEMO_EMBEDDING_ID = 'demo-lexical';
export function listEmbeddingProviders(env?: ProviderEnv): ProviderDescriptor[];
export function getEmbeddingProvider(id: string, env?: ProviderEnv): EmbeddingProvider;
```

`ProviderEnv` is defined in `src/providers/env.ts` (written by the providers agent):

```ts
export interface ProviderEnv {
  openaiApiKey?: string; anthropicApiKey?: string; googleApiKey?: string;
  pineconeApiKey?: string; pineconeIndex?: string; forceLocal?: boolean;
}
export function readServerEnv(): ProviderEnv;   // server-only, reads process.env
export const EMPTY_ENV: ProviderEnv;
```

## `src/providers/vectorstores/`

```ts
export const IN_MEMORY_STORE_ID = 'in-memory';
export function listVectorStores(env?: ProviderEnv): ProviderDescriptor[];
export function getVectorStore(id: string, env?: ProviderEnv): VectorStore;
export { InMemoryVectorStore } from './in-memory';
```

## `src/core/retrieval/`

```ts
// keyword.ts
export class Bm25Index {
  constructor(docs: { id: string; text: string }[], opts?: { k1?: number; b?: number });
  search(query: string, topK: number): { id: string; score: number; matchedTerms: string[] }[];
  readonly size: number;
}

// index.ts
export interface RetrievalDeps {
  embedding: EmbeddingProvider;
  store: VectorStore;
  reranker?: Reranker;
}
export interface RetrievalArgs {
  query: string;
  chunks: Chunk[];              // the full chunk set, for funnel counts + BM25
  namespace: string;
  config: RetrievalConfig;
  contextTemplate: ContextTemplate;
  deps: RetrievalDeps;
  onEvent?: (e: TraceEvent) => void;
}
export function runRetrieval(args: RetrievalArgs): Promise<RetrievalRun>;

export interface AnswerArgs extends RetrievalArgs { llm: LLMProvider; }
export function runAnswer(args: AnswerArgs): Promise<AnswerRun>;
```

## `src/core/context/`

```ts
export function assembleContext(args: {
  question: string;
  retrieved: RetrievedChunk[];
  template: ContextTemplate;
  maxChunks: number;
  maxTokens: number;
}): AssembledContext;

export const DEFAULT_SYSTEM_PROMPT: string;
export function renderContextBlock(block: ContextBlock, template: ContextTemplate): string;
```

## `src/core/security/`

```ts
// injection.ts
export function scanForInjection(text: string): InjectionScan;
export const INJECTION_RULES: { id: string; label: string; severity: Severity; explanation: string }[];

// sanitize.ts
export function sanitizeFileName(name: string): string;
export function maskSecret(value: string): string;          // "sk-…4f2a" — never the middle
export function redactForLog(value: unknown): unknown;
```

## `src/providers/rerankers/` and `src/providers/llms/`

```ts
export const DEMO_RERANKER_ID = 'demo-lexical-rerank';
export function listRerankers(env?: ProviderEnv): ProviderDescriptor[];
export function getReranker(id: string, env?: ProviderEnv): Reranker;

export const DEMO_LLM_ID = 'demo-extractive';
export function listLLMProviders(env?: ProviderEnv): ProviderDescriptor[];
export function getLLMProvider(id: string, env?: ProviderEnv): LLMProvider;
```

## `src/core/evaluation/`

```ts
export interface EvaluationArgs {
  experiment: Experiment;
  cases: EvaluationCase[];
  chunks: Chunk[];
  namespace: string;
  deps: RetrievalDeps & { llm: LLMProvider };
  onProgress?: (done: number, total: number) => void;
}
export function runEvaluation(args: EvaluationArgs): Promise<EvaluationRun>;
export function compareRuns(runs: EvaluationRun[]): ComparisonReport;
export const METRIC_INFO: Record<string, {
  label: string; kind: MetricKind; lowerIsBetter: boolean; explanation: string; limitation: string;
}>;
```

Metric ids (all must be produced): `retrieval_precision`, `retrieval_recall`,
`context_precision`, `context_recall`, `answer_relevance`, `groundedness`,
`citation_correctness`, `latency_ms`.

## `src/core/trace/`

```ts
export class TraceRecorder {
  constructor(experimentId: string, startedAtMs?: number);
  mark(stage: TraceStage, label: string, detail?: Record<string, unknown>): () => void; // returns end()
  event(stage: TraceStage, label: string, durationMs: number, detail?: Record<string, unknown>, status?: TraceEvent['status']): void;
  warn(d: Diagnostic): void;
  snapshot(): ExecutionTrace;
  reset(): void;
}
export function analyzeForWarnings(args: {
  chunks?: Chunk[]; retrieval?: RetrievalRun; config?: ExperimentConfig;
}): Diagnostic[];
```

## `src/core/demo/`

```ts
export interface DemoDoc { name: string; format: DocumentFormat; content: string; assigned: AssignedMetadata; }
export const DEMO_DOCUMENTS: DemoDoc[];
export const DEMO_EVALUATION_CASES: EvaluationCase[];
export const DEMO_QUESTIONS: string[];
```

## `src/core/experiments/`

```ts
// engine.ts — the ephemeral, isomorphic RAG engine. One instance per experiment.
export class RagEngine {
  readonly experiment: Experiment;
  static create(opts: { source: 'demo' | 'upload'; label?: string; ttlMinutes?: number; env?: ProviderEnv }): RagEngine;
  addDocument(input: ParseInput): Promise<DocumentRef>;
  loadDemo(): Promise<void>;
  rechunk(config?: ChunkingConfig): Promise<ChunkSet>;
  index(): Promise<{ vectors: number; dimensions: number }>;
  retrieve(query: string): Promise<RetrievalRun>;
  answer(query: string): Promise<AnswerRun>;
  evaluate(cases?: EvaluationCase[]): Promise<EvaluationRun>;
  clone(overrides?: Partial<ExperimentConfig>): Promise<RagEngine>;
  updateConfig(patch: DeepPartial<ExperimentConfig>): Promise<void>;
  destroy(): Promise<void>;
  isExpired(): boolean;
  get documents(): ParsedDocument[];
  get chunkSet(): ChunkSet | null;
  get trace(): ExecutionTrace;
}
```
