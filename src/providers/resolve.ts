import type {
  EmbeddingProvider,
  LLMProvider,
  ProviderDescriptor,
  Reranker,
  VectorStore,
} from '@/core/types';
import type { ProviderEnv } from './env';
import { getEmbeddingProvider, listEmbeddingProviders, DEMO_EMBEDDING_ID } from './embeddings';
import { OPENAI_EMBEDDING_ID, OPENAI_EMBEDDING_DIMENSIONS } from './embeddings/openai';
import { GOOGLE_EMBEDDING_ID, GOOGLE_EMBEDDING_DIMENSIONS } from './embeddings/google';
import { LOCAL_EMBEDDING_DIMENSIONS } from './embeddings/local';
import { getVectorStore, listVectorStores, IN_MEMORY_STORE_ID, InMemoryVectorStore } from './vectorstores';
import { getLLMProvider, listLLMProviders, DEMO_LLM_ID } from './llms';
import { getReranker, listRerankers, DEMO_RERANKER_ID } from './rerankers';
import { ProxyEmbeddingProvider, ProxyLLMProvider, ProxyReranker, ProxyVectorStore } from './proxy';

export interface ProviderCatalog {
  embeddings: ProviderDescriptor[];
  vectorStores: ProviderDescriptor[];
  llms: ProviderDescriptor[];
  rerankers: ProviderDescriptor[];
  /** True when the server holds no external credentials at all. */
  fullyLocal: boolean;
}

export interface ProviderResolvers {
  embedding(id: string): EmbeddingProvider;
  vectorStore(id: string): VectorStore;
  llm(id: string): LLMProvider;
  reranker(id: string): Reranker;
}

export function buildCatalog(env: ProviderEnv): ProviderCatalog {
  const embeddings = listEmbeddingProviders(env);
  const vectorStores = listVectorStores(env);
  const llms = listLLMProviders(env);
  const rerankers = listRerankers(env);
  const fullyLocal = [...embeddings, ...vectorStores, ...llms, ...rerankers].every(
    (d) => !d.isExternal || !d.available,
  );
  return { embeddings, vectorStores, llms, rerankers, fullyLocal };
}

/** Resolvers for code running on the server, where the real keys are available. */
export function serverResolvers(env: ProviderEnv): ProviderResolvers {
  return {
    embedding: (id) => getEmbeddingProvider(id, env),
    vectorStore: (id) => getVectorStore(id, env),
    llm: (id) => getLLMProvider(id, env),
    reranker: (id) => getReranker(id, env),
  };
}

function find(list: ProviderDescriptor[], id: string): ProviderDescriptor | undefined {
  return list.find((d) => d.id === id);
}

/**
 * Resolvers for code running in the browser. Local providers are constructed
 * directly so they never touch the network; external ones become proxies that
 * call RAGLab's own API route, keeping credentials server-side.
 */
export function clientResolvers(catalog: ProviderCatalog): ProviderResolvers {
  return {
    embedding: (id) => {
      const d = find(catalog.embeddings, id);
      if (!d) return getEmbeddingProvider(DEMO_EMBEDDING_ID);
      if (!d.isExternal) return getEmbeddingProvider(id);
      if (!d.available) throw new Error(d.unavailableReason ?? `${d.label} is not configured.`);
      return new ProxyEmbeddingProvider(d, externalDimensions(id));
    },
    vectorStore: (id) => {
      const d = find(catalog.vectorStores, id);
      if (!d || id === IN_MEMORY_STORE_ID) return new InMemoryVectorStore();
      if (!d.available) throw new Error(d.unavailableReason ?? `${d.label} is not configured.`);
      return new ProxyVectorStore(d);
    },
    llm: (id) => {
      const d = find(catalog.llms, id);
      if (!d) return getLLMProvider(DEMO_LLM_ID);
      if (!d.isExternal) return getLLMProvider(id);
      if (!d.available) throw new Error(d.unavailableReason ?? `${d.label} is not configured.`);
      return new ProxyLLMProvider(d);
    },
    reranker: (id) => {
      const d = find(catalog.rerankers, id);
      if (!d) return getReranker(DEMO_RERANKER_ID);
      if (!d.isExternal) return getReranker(id);
      if (!d.available) throw new Error(d.unavailableReason ?? `${d.label} is not configured.`);
      return new ProxyReranker(d);
    },
  };
}

/**
 * Dimensions for external embedding models, needed client-side before the first
 * call so the engine can report them. Kept here rather than in the provider
 * modules because those are server-only.
 */
function externalDimensions(id: string): number {
  switch (id) {
    case OPENAI_EMBEDDING_ID:
      return OPENAI_EMBEDDING_DIMENSIONS;
    case GOOGLE_EMBEDDING_ID:
      return GOOGLE_EMBEDDING_DIMENSIONS;
    default:
      return LOCAL_EMBEDDING_DIMENSIONS;
  }
}

export const LOCAL_ONLY_CATALOG_IDS = {
  embedding: DEMO_EMBEDDING_ID,
  vectorStore: IN_MEMORY_STORE_ID,
  llm: DEMO_LLM_ID,
  reranker: DEMO_RERANKER_ID,
} as const;
