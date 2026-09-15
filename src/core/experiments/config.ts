import { DEFAULT_CHUNKING } from '@/core/types/chunk';
import { DEFAULT_RETRIEVAL } from '@/core/types/retrieval';
import type { ExperimentConfig, ContextTemplate } from '@/core/types';
import { DEMO_EMBEDDING_ID } from '@/providers/embeddings';
import { IN_MEMORY_STORE_ID } from '@/providers/vectorstores';
import { DEMO_LLM_ID } from '@/providers/llms';
import { DEMO_RERANKER_ID } from '@/providers/rerankers';
import { DEFAULT_SYSTEM_PROMPT } from '@/core/context';

export const DEFAULT_CONTEXT_TEMPLATE: ContextTemplate = {
  system: DEFAULT_SYSTEM_PROMPT,
  includeDocumentName: true,
  includePage: true,
  includeSection: true,
  includeCitationLabel: true,
  blockSeparator: '\n\n---\n\n',
};

export function defaultExperimentConfig(): ExperimentConfig {
  return {
    chunking: { ...DEFAULT_CHUNKING, separators: [...DEFAULT_CHUNKING.separators] },
    retrieval: { ...DEFAULT_RETRIEVAL, filter: { combinator: 'and', clauses: [] } },
    providers: {
      embedding: DEMO_EMBEDDING_ID,
      vectorStore: IN_MEMORY_STORE_ID,
      // Deliberately the extractive baseline, not `auto`: a fresh experiment must
      // never begin by downloading a 350 MB model or contacting a vendor. `auto`
      // is one click away in the provider picker for anyone who wants the chain.
      llm: DEMO_LLM_ID,
      reranker: DEMO_RERANKER_ID,
    },
    assignedMetadata: {},
    context: { ...DEFAULT_CONTEXT_TEMPLATE },
  };
}

/**
 * Which downstream artefacts a config change invalidates. Getting this wrong is
 * how a playground silently shows results from a configuration the user has
 * already changed, so it is computed explicitly rather than by re-running
 * everything on every keystroke.
 */
export interface Invalidation {
  chunks: boolean;
  vectors: boolean;
  retrieval: boolean;
}

export function invalidationFor(prev: ExperimentConfig, next: ExperimentConfig): Invalidation {
  const chunkingChanged = JSON.stringify(prev.chunking) !== JSON.stringify(next.chunking);
  const assignedChanged = JSON.stringify(prev.assignedMetadata) !== JSON.stringify(next.assignedMetadata);
  const embeddingChanged = prev.providers.embedding !== next.providers.embedding;
  const storeChanged = prev.providers.vectorStore !== next.providers.vectorStore;
  const retrievalChanged =
    JSON.stringify(prev.retrieval) !== JSON.stringify(next.retrieval) ||
    JSON.stringify(prev.context) !== JSON.stringify(next.context) ||
    prev.providers.llm !== next.providers.llm ||
    prev.providers.reranker !== next.providers.reranker;

  const chunks = chunkingChanged || assignedChanged;
  const vectors = chunks || embeddingChanged || storeChanged;
  return { chunks, vectors, retrieval: vectors || retrievalChanged };
}

/** Flat, comparable view of the settings that actually change results. */
export function summarizeConfig(config: ExperimentConfig): Record<string, string | number | boolean> {
  return {
    strategy: config.chunking.strategy,
    chunkSize: config.chunking.chunkSize,
    chunkOverlap: config.chunking.chunkOverlap,
    sizeUnit: config.chunking.unit,
    minChunkSize: config.chunking.minChunkSize,
    maxChunkSize: config.chunking.maxChunkSize,
    retrievalMode: config.retrieval.mode,
    topK: config.retrieval.topK,
    similarityThreshold: config.retrieval.similarityThreshold,
    metadataFilter: config.retrieval.metadataFilterEnabled,
    reranking: config.retrieval.rerankEnabled,
    rerankTopN: config.retrieval.rerankTopN,
    hybridAlpha: config.retrieval.hybridAlpha,
    fusion: config.retrieval.fusion,
    maxContextChunks: config.retrieval.maxContextChunks,
    embedding: config.providers.embedding,
    vectorStore: config.providers.vectorStore,
    llm: config.providers.llm,
    reranker: config.providers.reranker,
  };
}
