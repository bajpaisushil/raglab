import type { ParsedDocument } from './document';
import type { AssignedMetadata, MetadataFilter } from './metadata';

/** Every provider advertises whether using it sends data off the device. */
export type ProviderKind = 'demo' | 'local' | 'external';

export interface ProviderDescriptor {
  id: string;
  label: string;
  kind: ProviderKind;
  /** True when invoking this provider transmits document text to a third party. */
  isExternal: boolean;
  /** Honest one-line description of what this implementation actually does. */
  notes: string;
  /** False when required configuration (an API key, an index) is missing. */
  available: boolean;
  /** Why it is unavailable, shown in the UI. */
  unavailableReason?: string;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export interface ParseInput {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  assigned?: AssignedMetadata;
  /** Stable id to assign to the resulting document. */
  documentId?: string;
}

/** Spelling used in the original RAGLab spec; kept as an alias. */
export type ParsedInput = ParseInput;

export interface DocumentParser {
  readonly id: string;
  readonly label: string;
  supports(fileName: string, mimeType: string): boolean;
  parse(input: ParseInput): Promise<ParsedDocument>;
}

// ---------------------------------------------------------------------------
// Embeddings
// ---------------------------------------------------------------------------

export interface EmbeddingProvider {
  readonly descriptor: ProviderDescriptor;
  readonly dimensions: number;
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
}

// ---------------------------------------------------------------------------
// Vector store
// ---------------------------------------------------------------------------

export interface VectorRecord {
  id: string;
  values: number[];
  /** Flattened chunk metadata. Nested objects are flattened to `custom.foo`. */
  metadata: Record<string, unknown>;
  /**
   * Chunk text. Stored alongside the vector so retrieval can show the exact
   * string that will be placed in the LLM context — the embedding is only the
   * lookup key, the text is the payload.
   */
  text?: string;
}

export interface SearchQuery {
  vector?: number[];
  /** Raw query text, used by keyword/hybrid modes. */
  text?: string;
  topK: number;
  filter?: MetadataFilter;
  minScore?: number;
  includeValues?: boolean;
}

export interface SearchResult {
  id: string;
  score: number;
  values?: number[];
  metadata: Record<string, unknown>;
  text?: string;
}

export interface VectorStore {
  readonly descriptor: ProviderDescriptor;
  upsert(namespace: string, vectors: VectorRecord[]): Promise<void>;
  search(namespace: string, query: SearchQuery): Promise<SearchResult[]>;
  deleteNamespace(namespace: string): Promise<void>;
  /** Optional introspection used by the dashboard counters. */
  stats?(namespace: string): Promise<{ count: number; dimensions: number | null }>;
  /** Optional: fetch every record in a namespace (in-memory store only). */
  listAll?(namespace: string): Promise<VectorRecord[]>;
}

// ---------------------------------------------------------------------------
// Reranking
// ---------------------------------------------------------------------------

export interface RerankCandidate {
  id: string;
  text: string;
  score: number;
  metadata: Record<string, unknown>;
}

export interface RerankInput {
  query: string;
  candidates: RerankCandidate[];
  topN: number;
}

export interface RerankResult {
  id: string;
  rerankScore: number;
  previousRank: number;
  newRank: number;
  /** Human-readable reason, shown in the Retrieval Inspector. */
  rationale: string;
}

export interface Reranker {
  readonly descriptor: ProviderDescriptor;
  rerank(input: RerankInput): Promise<RerankResult[]>;
}

// ---------------------------------------------------------------------------
// LLM
// ---------------------------------------------------------------------------

export interface ContextBlock {
  chunkId: string;
  /** Rendered header lines, e.g. `[Document: Leave Policy]`, `[Page: 3]`. */
  header: string[];
  text: string;
  estimatedTokens: number;
  rank: number;
  /** Label used for citations, e.g. `S1`. */
  citationLabel: string;
}

export interface GenerateInput {
  system: string;
  /** Fully rendered prompt exactly as it will be sent. */
  prompt: string;
  context: ContextBlock[];
  question: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface Citation {
  citationLabel: string;
  chunkId: string;
  documentName?: string;
  page?: number;
  section?: string;
  /** Whether the cited chunk actually supports the sentence, when checkable. */
  verified?: boolean;
}

export interface GenerateOutput {
  text: string;
  citations: Citation[];
  usage?: { inputTokens?: number; outputTokens?: number };
  finishReason?: string;
  providerId: string;
  /** True for the demo extractive answerer — same input always gives same output. */
  isDeterministic: boolean;
  notes: string[];
  /** True when the provider declined to answer from the given context. */
  abstained: boolean;
}

export interface LLMProvider {
  readonly descriptor: ProviderDescriptor;
  generate(input: GenerateInput): Promise<GenerateOutput>;
}
