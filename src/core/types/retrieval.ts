import type { ChunkMetadata, MetadataFilter } from './metadata';
import type { InjectionFinding } from './security';
import type { ContextBlock } from './providers';
import type { Diagnostic } from './warnings';

export type RetrievalMode = 'vector' | 'keyword' | 'hybrid';
export type FusionMethod = 'rrf' | 'weighted';

export interface RetrievalConfig {
  mode: RetrievalMode;
  topK: number;
  /** Cosine similarity floor, 0..1. Results below are dropped (and counted). */
  similarityThreshold: number;
  metadataFilterEnabled: boolean;
  filter: MetadataFilter;
  rerankEnabled: boolean;
  /** How many of the topK survive reranking into the context. */
  rerankTopN: number;
  /** `weighted` fusion only: 1 = pure vector, 0 = pure keyword. */
  hybridAlpha: number;
  fusion: FusionMethod;
  /** Reciprocal-rank-fusion constant. */
  rrfK: number;
  maxContextChunks: number;
  maxContextTokens: number;
  dedupeNearDuplicates: boolean;
}

export const DEFAULT_RETRIEVAL: RetrievalConfig = {
  mode: 'vector',
  topK: 5,
  similarityThreshold: 0.15,
  metadataFilterEnabled: false,
  filter: { combinator: 'and', clauses: [] },
  rerankEnabled: false,
  rerankTopN: 3,
  hybridAlpha: 0.5,
  fusion: 'rrf',
  rrfK: 60,
  maxContextChunks: 5,
  maxContextTokens: 2000,
  dedupeNearDuplicates: true,
};

export interface RetrievedChunk {
  chunkId: string;
  rank: number;
  text: string;
  metadata: ChunkMetadata;

  /** Raw cosine similarity, present for vector and hybrid modes. */
  vectorScore?: number;
  /** BM25 score, present for keyword and hybrid modes. */
  keywordScore?: number;
  /** Normalized score after fusion (or just the vector score in vector mode). */
  fusedScore: number;
  rerankScore?: number;
  /** The score the final ordering is based on. */
  finalScore: number;

  /** Rank before reranking, so the inspector can show movement. */
  rankBeforeRerank?: number;
  rerankRationale?: string;

  includedInContext: boolean;
  exclusionReason?: string;

  /** Query terms found in this chunk — drives keyword highlighting in the UI. */
  matchedTerms: string[];
  injectionFindings: InjectionFinding[];
}

export type FunnelStageId =
  | 'total'
  | 'metadataFilter'
  | 'vectorSearch'
  | 'threshold'
  | 'rerank'
  | 'context';

export interface FunnelStage {
  id: FunnelStageId;
  label: string;
  /** Candidates remaining after this stage. */
  count: number;
  /** Candidates removed by this stage. */
  removed: number;
  applied: boolean;
  /** Short explanation, e.g. `department = HR`. */
  detail: string;
}

export interface RetrievalFunnel {
  stages: FunnelStage[];
  totalChunks: number;
  finalContextChunks: number;
}

export interface AssembledContext {
  system: string;
  blocks: ContextBlock[];
  question: string;
  /** The exact string handed to the LLM provider. */
  renderedPrompt: string;
  estimatedTokens: number;
  truncated: boolean;
  droppedChunkIds: string[];
  injectionFindings: InjectionFinding[];
}

export interface RetrievalRun {
  id: string;
  query: string;
  /** Snapshot so the inspector always reflects the config that actually ran. */
  config: RetrievalConfig;
  embeddingProviderId: string;
  vectorStoreId: string;
  rerankerId?: string;

  queryVectorPreview: number[] | null;
  queryVectorDimensions: number | null;

  results: RetrievedChunk[];
  funnel: RetrievalFunnel;
  context: AssembledContext | null;

  timings: {
    embedMs: number;
    filterMs: number;
    searchMs: number;
    rerankMs: number;
    contextMs: number;
    totalMs: number;
  };
  diagnostics: Diagnostic[];
  ranAt: string;
}

export interface AnswerRun {
  id: string;
  retrieval: RetrievalRun;
  answer: string;
  citations: import('./providers').Citation[];
  llmProviderId: string;
  isDeterministic: boolean;
  abstained: boolean;
  notes: string[];
  llmMs: number;
  totalMs: number;
  diagnostics: Diagnostic[];
  ranAt: string;
}
