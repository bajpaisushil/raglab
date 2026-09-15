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
import {
  getLLMProvider,
  listLLMProviders,
  DEMO_LLM_ID,
  AUTO_LLM_ID,
  ANTHROPIC_LLM_ID,
  OPENAI_LLM_ID,
  GOOGLE_LLM_ID,
  LOCAL_LLM_ID,
  chooseAuto,
  autoTierNote,
} from './llms';
import type { GenerateInput, GenerateOutput } from '@/core/types';
import { getReranker, listRerankers, DEMO_RERANKER_ID } from './rerankers';
import { ProxyEmbeddingProvider, ProxyLLMProvider, ProxyReranker, ProxyVectorStore } from './proxy';

export interface ProviderCatalog {
  embeddings: ProviderDescriptor[];
  vectorStores: ProviderDescriptor[];
  llms: ProviderDescriptor[];
  rerankers: ProviderDescriptor[];
  /** True when the server holds no external credentials at all. */
  fullyLocal: boolean;
  /**
   * True when this catalogue could not be fetched and is a local-only stand-in.
   * `fullyLocal` then means "nothing external is reachable from here", NOT the
   * verified fact that the server holds no credentials — the UI must not state
   * the second when it only knows the first.
   */
  degraded?: boolean;
}

/**
 * API keys the user typed into the UI. Held in memory for the session only —
 * never written to storage, never included in an experiment's config, and
 * never part of anything exported.
 */
export interface ClientKeys {
  anthropic?: string;
  openai?: string;
  google?: string;
}

const CLIENT_KEY_FOR: Record<string, keyof ClientKeys> = {
  [ANTHROPIC_LLM_ID]: 'anthropic',
  [OPENAI_LLM_ID]: 'openai',
  [GOOGLE_LLM_ID]: 'google',
};

/**
 * Wraps the provider `auto` resolved to, so the answer still reports which tier
 * served it when the chain is decided in the browser rather than on the server.
 */
class ClientAutoLLMProvider implements LLMProvider {
  constructor(
    readonly descriptor: ProviderDescriptor,
    private readonly inner: LLMProvider,
    private readonly note: string,
  ) {}

  async generate(input: GenerateInput): Promise<GenerateOutput> {
    const out = await this.inner.generate(input);
    return { ...out, notes: [this.note, ...out.notes] };
  }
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
 * The catalogue as the browser should see it, given the keys the user typed.
 *
 * `buildCatalog` runs on the server and can only know about the server's
 * credentials, so a hosted provider the user has supplied their own key for
 * arrives marked unavailable. Left uncorrected the picker disables the very
 * option the key was entered to enable, and `auto` resolves as though the key
 * did not exist.
 */
export function effectiveCatalog(catalog: ProviderCatalog, keys: ClientKeys = {}): ProviderCatalog {
  const ownKey = (id: string): string | undefined => {
    const own = CLIENT_KEY_FOR[id];
    return own ? keys[own]?.trim() || undefined : undefined;
  };

  /**
   * On-device providers run in this tab, so the server's probe is the wrong
   * authority for them: it reports whether *Node* could import the package.
   * The browser bundle statically includes the module, so it is present here
   * whatever the server concluded — and if the runtime load still fails (no
   * WebGPU, blocked WASM) the provider throws a specific error at call time,
   * which is a far better signal than a permanently greyed-out option.
   *
   * This also removes a race: the catalogue is fetched once, and the server's
   * availability probe is asynchronous, so a fetch landing in that window used
   * to lock these options for the rest of the session.
   */
  const unlockLocal = (d: ProviderDescriptor): ProviderDescriptor =>
    d.kind === 'local' && !d.available
      ? { ...d, available: true, unavailableReason: undefined }
      : d;

  const llms = catalog.llms.map(unlockLocal).map((d) =>
    !d.available && ownKey(d.id)
      ? { ...d, available: true, unavailableReason: undefined, notes: `${d.notes} Using the key you entered in this tab.` }
      : d,
  );

  const choice = chooseAuto({
    anthropic: Boolean(llms.find((d) => d.id === ANTHROPIC_LLM_ID)?.available),
    openai: Boolean(llms.find((d) => d.id === OPENAI_LLM_ID)?.available),
    google: Boolean(llms.find((d) => d.id === GOOGLE_LLM_ID)?.available),
    onDevice: Boolean(llms.find((d) => d.id === LOCAL_LLM_ID)?.available),
  });

  const withAuto = llms.map((d) =>
    d.id === AUTO_LLM_ID
      ? {
          ...d,
          kind: choice.kind,
          isExternal: choice.sendsDataOut,
          notes: `${d.notes.split(' Right now it resolves to:')[0]} Right now it resolves to: ${choice.reason}`,
        }
      : d,
  );

  const fullyLocal =
    [
      ...catalog.embeddings.map(unlockLocal),
      ...catalog.vectorStores,
      ...withAuto,
      ...catalog.rerankers.map(unlockLocal),
    ].every(
      (d) => !d.isExternal || !d.available,
    );

  return {
    ...catalog,
    embeddings: catalog.embeddings.map(unlockLocal),
    rerankers: catalog.rerankers.map(unlockLocal),
    llms: withAuto,
    fullyLocal,
  };
}

/**
 * Resolvers for code running in the browser. Local providers are constructed
 * directly so they never touch the network; external ones become proxies that
 * call RAGLab's own API route, keeping credentials server-side.
 */
export function clientResolvers(rawCatalog: ProviderCatalog, keys: ClientKeys = {}): ProviderResolvers {
  // Corrected here rather than at the call site so resolution and the UI can
  // never disagree about what is reachable: one function decides, both read it.
  const catalog = effectiveCatalog(rawCatalog, keys);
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

      // A hosted provider is reachable if the server holds a key *or* the user
      // supplied one here; the key travels with the request either way.
      const reachable = (providerId: string): boolean => {
        const descriptor = find(catalog.llms, providerId);
        const own = CLIENT_KEY_FOR[providerId];
        return Boolean(descriptor?.available) || Boolean(own && keys[own]?.trim());
      };

      const hosted = (descriptor: ProviderDescriptor): LLMProvider => {
        const own = CLIENT_KEY_FOR[descriptor.id];
        return new ProxyLLMProvider(descriptor, own ? keys[own]?.trim() || undefined : undefined);
      };

      if (id === AUTO_LLM_ID) {
        // Resolved in the browser, because this is the only place the user's
        // own keys exist. The server repeats the decision for its own env when
        // the chain lands on a hosted tier.
        const choice = chooseAuto({
          anthropic: reachable(ANTHROPIC_LLM_ID),
          openai: reachable(OPENAI_LLM_ID),
          google: reachable(GOOGLE_LLM_ID),
          onDevice: Boolean(find(catalog.llms, LOCAL_LLM_ID)?.available),
        });
        const target = find(catalog.llms, choice.id);
        const inner =
          choice.tier === 'hosted' && target ? hosted(target) : getLLMProvider(choice.id);
        return new ClientAutoLLMProvider(d, inner, autoTierNote(choice));
      }

      if (!d.isExternal) return getLLMProvider(id);
      if (!reachable(id)) throw new Error(d.unavailableReason ?? `${d.label} is not configured.`);
      return hosted(d);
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
