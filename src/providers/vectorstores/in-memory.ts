import type {
  ChunkMetadata,
  MetadataFilter,
  ProviderDescriptor,
  SearchQuery,
  SearchResult,
  VectorRecord,
  VectorStore,
} from '@/core/types';
import { matchesFilter, unflattenMetadata } from '@/core/metadata';
import { dot, norm, toUnitScore } from '@/core/util/vector';

export const IN_MEMORY_STORE_ID = 'in-memory';

/**
 * Frozen: `listVectorStores` hands the same object to every caller, and a UI
 * that flipped `available` on it would change what every other caller sees.
 */
export const IN_MEMORY_DESCRIPTOR: ProviderDescriptor = Object.freeze({
  id: IN_MEMORY_STORE_ID,
  label: 'In-memory (local)',
  kind: 'local',
  isExternal: false,
  notes:
    'Exhaustive cosine search over vectors held in RAM. No ANN index, no network, no persistence — vectors disappear when the experiment is destroyed or the process restarts.',
  available: true,
});

interface StoredRecord {
  id: string;
  values: number[];
  metadata: Record<string, unknown>;
  text?: string;
  /**
   * L2 norm cached at upsert time. Records are immutable once stored, so the
   * norm can never drift, and search becomes one dot product per record
   * instead of a full norm computation per record per query.
   */
  norm: number;
  /**
   * Unflattened view of `metadata`, also cached at upsert time: the metadata
   * filter runs against `ChunkMetadata`, and re-parsing the flat record on
   * every query would dominate the cost of the search itself.
   */
  parsed: ChunkMetadata;
}

interface NamespaceState {
  records: Map<string, StoredRecord>;
  /** Dimension the namespace was established with; null while it is empty. */
  dimensions: number | null;
}

function hasActiveClauses(filter: MetadataFilter | undefined): filter is MetadataFilter {
  return Boolean(filter?.clauses?.some((clause) => clause && clause.enabled));
}

function requireNamespace(namespace: string): string {
  const ns = (namespace ?? '').trim();
  // The namespace is the experiment isolation boundary. An empty one would
  // silently merge every experiment's vectors into a single bucket, so it is
  // rejected rather than defaulted.
  if (ns.length === 0) throw new Error('A namespace (experiment id) is required for every vector store operation.');
  return ns;
}

function assertFiniteVector(id: string, values: unknown): number[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`Vector "${id}" has no values; nothing to index.`);
  }
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(`Vector "${id}" contains a non-finite value; the embedding provider returned NaN or Infinity.`);
    }
  }
  return values as number[];
}

/**
 * Copies the metadata one level deeper than a spread does. `sectionPath` is an
 * array and `custom` is an object: sharing either would let a caller mutate a
 * stored record through the object it handed in, or through a search result it
 * was handed back — and the stored copy is what every later filter runs on.
 */
function copyMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    if (Array.isArray(value)) out[key] = value.slice();
    else if (value && typeof value === 'object') out[key] = { ...(value as Record<string, unknown>) };
    else out[key] = value;
  }
  return out;
}

/**
 * The zero-cost default vector store: everything stays in this process, so in
 * the browser no document text or embedding ever leaves the device.
 */
export class InMemoryVectorStore implements VectorStore {
  readonly descriptor: ProviderDescriptor = IN_MEMORY_DESCRIPTOR;

  private readonly namespaces = new Map<string, NamespaceState>();

  async upsert(namespace: string, vectors: VectorRecord[]): Promise<void> {
    const ns = requireNamespace(namespace);
    if (!vectors || vectors.length === 0) return;

    const state = this.namespaces.get(ns) ?? { records: new Map<string, StoredRecord>(), dimensions: null };

    // Validate the whole batch before mutating anything: a half-applied batch
    // would leave the namespace in a state no caller can reason about.
    let dimensions = state.dimensions;
    const prepared: StoredRecord[] = [];
    for (const record of vectors) {
      const id = (record?.id ?? '').trim();
      if (id.length === 0) throw new Error('Every vector record needs a non-empty id.');
      const values = assertFiniteVector(id, record.values);

      if (dimensions === null) {
        dimensions = values.length;
      } else if (values.length !== dimensions) {
        // Switching embedding model without reindexing is the most common
        // silent RAG failure: the store keeps answering, but the similarities
        // are computed across two incompatible spaces. Fail loudly instead.
        throw new Error(
          `Vector dimension mismatch in namespace "${ns}": the namespace holds ${dimensions}-dimensional vectors but "${id}" is ${values.length}-dimensional. ` +
            'This usually means the embedding provider changed without reindexing — delete the namespace and index again.',
        );
      }

      // Copy the values: callers routinely reuse or mutate the array they
      // passed in, and a shared reference would corrupt the cached norm.
      const copied = values.slice();
      const metadata = copyMetadata(record.metadata);
      prepared.push({
        id,
        values: copied,
        metadata,
        text: record.text,
        norm: norm(copied),
        parsed: unflattenMetadata(metadata),
      });
    }

    for (const record of prepared) state.records.set(record.id, record);
    state.dimensions = dimensions;
    this.namespaces.set(ns, state);
  }

  async search(namespace: string, query: SearchQuery): Promise<SearchResult[]> {
    const ns = requireNamespace(namespace);
    const state = this.namespaces.get(ns);
    if (!state || state.records.size === 0) return [];

    if (!query.vector || query.vector.length === 0) {
      // This store scores by vector similarity only. Keyword and hybrid modes
      // are served by Bm25Index over the chunk set, not by the store, so a
      // missing query vector is a caller bug rather than an empty result.
      throw new Error(
        'In-memory vector search requires a query vector. Keyword-only retrieval is handled by the BM25 index, not by the vector store.',
      );
    }
    for (const v of query.vector) {
      // A non-finite component would make every cosine NaN, and NaN compares
      // false against everything: the results would survive `minScore`, sort
      // into an arbitrary order and look like a plausible ranking.
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new Error(
          'The query vector contains a non-finite value; the embedding provider returned NaN or Infinity for this query.',
        );
      }
    }
    if (state.dimensions !== null && query.vector.length !== state.dimensions) {
      throw new Error(
        `Query vector dimension mismatch in namespace "${ns}": the namespace holds ${state.dimensions}-dimensional vectors but the query is ${query.vector.length}-dimensional. ` +
          'The query was embedded with a different model than the index.',
      );
    }

    const queryNorm = norm(query.vector);
    const topK = Number.isFinite(query.topK) && query.topK > 0 ? Math.floor(query.topK) : 0;
    if (topK === 0) return [];

    const minScore = typeof query.minScore === 'number' && Number.isFinite(query.minScore) ? query.minScore : null;
    const filter = hasActiveClauses(query.filter) ? query.filter : null;

    const scored: SearchResult[] = [];
    for (const record of state.records.values()) {
      // Filter before scoring. A real vector database pre-filters inside the
      // index for the same reason: it is strictly cheaper, and it is what makes
      // the retrieval funnel honest — "removed by metadata filter" and "scored
      // too low" become two separate, countable stages rather than one blur.
      if (filter && !matchesFilter(record.parsed, filter)) continue;

      const cos = queryNorm === 0 || record.norm === 0 ? 0 : dot(query.vector, record.values) / (queryNorm * record.norm);
      // Rescaled from cosine's [-1,1] into [0,1] so `minScore` and the
      // similarity threshold in the UI mean the same thing everywhere.
      const score = toUnitScore(cos);
      if (minScore !== null && score < minScore) continue;

      scored.push({
        id: record.id,
        score,
        metadata: copyMetadata(record.metadata),
        text: record.text,
        values: query.includeValues ? record.values.slice() : undefined,
      });
    }

    // Ties broken by id so repeated runs of the same query are byte-identical,
    // which matters for the experiment comparison view.
    scored.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
    return scored.slice(0, topK);
  }

  /** Idempotent: deleting an unknown or already-deleted namespace is a no-op. */
  async deleteNamespace(namespace: string): Promise<void> {
    const ns = (namespace ?? '').trim();
    if (ns.length === 0) return;
    this.namespaces.delete(ns);
  }

  async stats(namespace: string): Promise<{ count: number; dimensions: number | null }> {
    const state = this.namespaces.get((namespace ?? '').trim());
    if (!state) return { count: 0, dimensions: null };
    return { count: state.records.size, dimensions: state.dimensions };
  }

  async listAll(namespace: string): Promise<VectorRecord[]> {
    const state = this.namespaces.get((namespace ?? '').trim());
    if (!state) return [];
    return Array.from(state.records.values(), (record) => ({
      id: record.id,
      values: record.values.slice(),
      metadata: copyMetadata(record.metadata),
      text: record.text,
    }));
  }

  /** Namespaces currently holding vectors — used by the dashboard counters. */
  listNamespaces(): string[] {
    return Array.from(this.namespaces.keys());
  }
}

/**
 * Shared instance for server route handlers, which are stateless between
 * requests and therefore need one common store to upsert into and search.
 * Browser-side engines construct their own private `new InMemoryVectorStore()`
 * so that destroying an experiment really does make its vectors unreachable.
 */
export const sharedInMemoryStore = new InMemoryVectorStore();
