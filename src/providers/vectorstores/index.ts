import type { ProviderDescriptor, VectorStore } from '@/core/types';
import type { ProviderEnv } from '@/providers/env';
import { IN_MEMORY_DESCRIPTOR, sharedInMemoryStore } from './in-memory';
import { PINECONE_STORE_ID, PineconeVectorStore, pineconeDescriptor } from './pinecone';

/**
 * Vector store registry.
 *
 * The in-memory store is always present and always available — RAGLab must run
 * end to end with no credentials at all. External stores appear in the list
 * whether or not they are configured, with an honest `available` flag and a
 * reason, so the UI can show what exists without pretending it is usable.
 */

export { IN_MEMORY_STORE_ID } from './in-memory';
export { PINECONE_STORE_ID } from './pinecone';

export function listVectorStores(env?: ProviderEnv): ProviderDescriptor[] {
  return [IN_MEMORY_DESCRIPTOR, pineconeDescriptor(env)];
}

/**
 * One live Pinecone client per (key, index) pair.
 *
 * The client caches the index-host lookup, which is a control-plane round trip
 * on a different domain; `getVectorStore` is called once per API request, so a
 * fresh client per call would add that round trip to every upsert, query and
 * delete. The credential is held here exactly as it is held on the client
 * instance itself — in process memory, never serialized, never logged — and the
 * slot is replaced whenever either half of the pair changes.
 */
let pineconeClient: { apiKey: string; indexName: string; store: PineconeVectorStore } | null = null;

function pineconeStore(apiKey: string, indexName: string, descriptor: ProviderDescriptor): PineconeVectorStore {
  if (pineconeClient && pineconeClient.apiKey === apiKey && pineconeClient.indexName === indexName) {
    return pineconeClient.store;
  }
  const store = new PineconeVectorStore({ apiKey, indexName, descriptor });
  pineconeClient = { apiKey, indexName, store };
  return store;
}

/**
 * Resolves a store id to a live client.
 *
 * The in-memory instance returned here is the process-wide singleton, because
 * server route handlers are stateless between requests and would otherwise
 * index into one store and search another. Code that owns its own lifecycle
 * (the browser-side engine) constructs `new InMemoryVectorStore()` directly so
 * that dropping the engine drops the vectors with it.
 */
export function getVectorStore(id: string, env?: ProviderEnv): VectorStore {
  const key = (typeof id === 'string' ? id : '').trim();

  if (key === PINECONE_STORE_ID) {
    const descriptor = pineconeDescriptor(env);
    // A configured-but-unusable external store fails loudly. Falling back to
    // the local store here would silently keep an experiment's vectors on the
    // server when the user explicitly asked for them to go to Pinecone.
    if (!descriptor.available) {
      throw new Error(descriptor.unavailableReason ?? 'Pinecone is not configured.');
    }
    return pineconeStore(env?.pineconeApiKey?.trim() ?? '', env?.pineconeIndex?.trim() ?? '', descriptor);
  }

  // `in-memory`, and anything unrecognised: a stale provider id in a saved
  // experiment config must not make the experiment unopenable, and the local
  // store is always correct — just not remote. The store returned always
  // reports its own identity through `descriptor`, so a caller that cares
  // which provider it got can tell it was not the one it named.
  return sharedInMemoryStore;
}

export { InMemoryVectorStore, sharedInMemoryStore, IN_MEMORY_DESCRIPTOR } from './in-memory';
export { PineconeVectorStore, pineconeDescriptor } from './pinecone';
