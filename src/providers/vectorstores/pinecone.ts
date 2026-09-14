import type {
  FilterOperator,
  MetadataFilter,
  MetadataFilterClause,
  ProviderDescriptor,
  SearchQuery,
  SearchResult,
  VectorRecord,
  VectorStore,
} from '@/core/types';
import { flattenMetadata, matchesFilter, unflattenMetadata } from '@/core/metadata';
import { clamp } from '@/core/util/stats';
import { excerpt } from '@/core/util/text';
import { toUnitScore } from '@/core/util/vector';
import type { ProviderEnv } from '@/providers/env';

export const PINECONE_STORE_ID = 'pinecone';

const CONTROL_PLANE = 'https://api.pinecone.io';
/** Pinecone pins request semantics to a dated API version; unset means "latest", which can change under us. */
const API_VERSION = '2024-10';

const UPSERT_BATCH = 100;
/** Pinecone caps topK at 1000 once metadata is included, and RAGLab always includes it. */
const MAX_TOP_K = 1000;
/**
 * Pinecone allows 40 KB of metadata per vector and the chunk text rides inside
 * it, so the text gets half of that and the structured fields keep the rest.
 * Measured in BYTES, not characters: 20 000 characters of CJK or emoji is
 * 60–80 KB, and Pinecone would reject the whole batch rather than truncate.
 */
const MAX_TEXT_BYTES = 20_000;
/** Pinecone has no payload field, so the chunk text is carried as a metadata key. */
const TEXT_KEY = 'text';

const REQUEST_TIMEOUT_MS = 20_000;

type PineconeScalar = string | number;
type PineconeValue = PineconeScalar | boolean | string[];
type PineconeFilter = Record<string, unknown>;

interface IndexDescription {
  host: string;
  metric: 'cosine' | 'dotproduct' | 'euclidean';
  dimension: number | null;
}

interface QueryMatch {
  id: string;
  score?: number;
  values?: number[];
  metadata?: Record<string, unknown>;
}

export function pineconeDescriptor(env?: ProviderEnv): ProviderDescriptor {
  const hasKey = Boolean(env?.pineconeApiKey);
  const hasIndex = Boolean(env?.pineconeIndex);
  const forced = Boolean(env?.forceLocal);

  let unavailableReason: string | undefined;
  if (forced) unavailableReason = 'RAGLAB_FORCE_LOCAL is set, so external providers are disabled.';
  else if (!hasKey && !hasIndex) unavailableReason = 'Set PINECONE_API_KEY and PINECONE_INDEX to enable Pinecone.';
  else if (!hasKey) unavailableReason = 'PINECONE_API_KEY is not set.';
  else if (!hasIndex) unavailableReason = 'PINECONE_INDEX is not set.';

  return {
    id: PINECONE_STORE_ID,
    label: 'Pinecone (external)',
    kind: 'external',
    isExternal: true,
    notes:
      'Serverless vector database over HTTPS. Embeddings, chunk metadata and the chunk text itself (Pinecone has no payload field, so the text is stored as a metadata value) are sent to Pinecone and stored there until RAGLab deletes the namespace.',
    available: unavailableReason === undefined,
    unavailableReason,
  };
}

// ---------------------------------------------------------------------------
// Namespace
// ---------------------------------------------------------------------------

/**
 * The namespace is the experiment isolation boundary, so it is normalized once
 * and the normalized value is what goes on the wire. Trimming at the guard but
 * sending the raw string would make `"exp_A"` and `"exp_A "` two different
 * namespaces remotely and one namespace locally.
 */
function requireNamespace(namespace: string): string {
  const ns = typeof namespace === 'string' ? namespace.trim() : '';
  if (ns.length === 0) throw new Error('A namespace (experiment id) is required for every vector store operation.');
  return ns;
}

// ---------------------------------------------------------------------------
// Metadata coercion
// ---------------------------------------------------------------------------

function coerceValue(value: unknown): PineconeValue | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const entry of value) {
      if (entry === null || typeof entry === 'object') continue;
      const coerced = coerceValue(entry);
      if (coerced !== undefined && !Array.isArray(coerced)) items.push(String(coerced));
    }
    return items.length > 0 ? items : undefined;
  }
  // Nested objects are the one thing Pinecone rejects outright. They are
  // dropped rather than JSON-stringified: a stringified object would look like
  // a present scalar to every later `exists`/`eq` filter and quietly lie.
  return undefined;
}

/**
 * Produces the metadata payload Pinecone receives.
 *
 * The record is passed through RAGLab's own flattener (`unflatten` then
 * `flatten`), which builds its output from a whitelist of `ChunkMetadata`
 * fields plus `custom.*` keys. That whitelist is this store's privacy
 * boundary: it is what stops a caller who hands us an object carrying more
 * than metadata — a whole `Chunk`, text included — from shipping document text
 * to a third party as a metadata value. It is also exactly the set of fields
 * `matchesFilter` can address, so nothing filterable is lost.
 *
 * Keys outside the whitelist (and values Pinecone cannot hold, such as nested
 * objects) are dropped, and the dropped names are returned so the caller can
 * say so out loud: a filter on a key that was never transmitted would
 * otherwise just silently match nothing.
 */
function toPineconeMetadata(raw: Record<string, unknown>): {
  metadata: Record<string, PineconeValue>;
  dropped: string[];
} {
  const source = raw && typeof raw === 'object' ? raw : {};
  const metadata: Record<string, PineconeValue> = {};
  for (const [key, value] of Object.entries(flattenMetadata(unflattenMetadata(source)))) {
    const coerced = coerceValue(value);
    if (coerced !== undefined) metadata[key] = coerced;
  }
  const dropped = Object.keys(source).filter((key) => !(key in metadata));
  return { metadata, dropped };
}

/** UTF-8 byte length of a single code point. */
function utf8Size(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/** Truncates to a UTF-8 byte budget on a code-point boundary (never mid-character). */
function truncateToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const size = utf8Size(ch.codePointAt(0) ?? 0);
    if (bytes + size > maxBytes) return { text: text.slice(0, end), truncated: true };
    bytes += size;
    end += ch.length;
  }
  return { text, truncated: false };
}

// ---------------------------------------------------------------------------
// Filter translation
// ---------------------------------------------------------------------------

const SERVER_OPS: Partial<Record<FilterOperator, string>> = {
  eq: '$eq',
  in: '$in',
  gt: '$gt',
  gte: '$gte',
  lt: '$lt',
  lte: '$lte',
};

const ORDERING_OPS = new Set<FilterOperator>(['gt', 'gte', 'lt', 'lte']);

/**
 * The only fields `flattenMetadata` writes as JSON numbers. Every other field
 * it writes reaches Pinecone as a string, and Pinecone compares by exact type:
 * `{page: {$gt: 2}}` against the string `"3"` matches nothing at all.
 */
const NUMERIC_FIELDS = new Set(['page', 'pageEnd']);

/**
 * Fields stored as a list. RAGLab matches a list field when *any* element
 * matches; Pinecone's scalar comparisons against a list field do not follow
 * that rule consistently, so these are never pushed down.
 */
const LIST_FIELDS = new Set(['sectionPath']);

const looksNumeric = (value: string): boolean => value.trim().length > 0 && Number.isFinite(Number(value));

/**
 * A clause value that compares identically in Pinecone and in `matchesFilter`,
 * or `undefined` when it does not.
 *
 * Pinecone compares by exact type, RAGLab compares stringified values, and the
 * asymmetry only ever runs one way: a type-mismatched comparison matches *less*
 * in Pinecone. Less is unrecoverable — the row never comes back, so no
 * client-side pass can re-admit it — which is why anything ambiguous is
 * rejected here and handled locally instead.
 */
function pushableScalar(field: string, value: unknown): PineconeScalar | undefined {
  if (LIST_FIELDS.has(field)) return undefined;
  if (NUMERIC_FIELDS.has(field)) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }
  // Stored as a string. A number here would be compared against a string
  // remotely (no match) but stringified locally (match), so it is not pushable;
  // neither is a numeric-looking string, which a future writer might have
  // stored as a number. Booleans never reach Pinecone at all — flattenMetadata
  // stringifies them — so they are not pushable either.
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || looksNumeric(trimmed)) return undefined;
  return trimmed;
}

/**
 * Translates one clause into Pinecone's filter DSL, or returns null when
 * Pinecone cannot express it faithfully. "Faithfully" is the important word:
 * a translation that is *stricter* than RAGLab's own matcher would drop rows
 * the user asked for, and no amount of client-side post-filtering can bring
 * them back. When in doubt the clause is left to the client.
 *
 * `ne`/`nin` are deliberately absent from `SERVER_OPS` even though Pinecone has
 * `$ne`/`$nin`: RAGLab treats a *missing* field as passing a negation (see
 * `core/metadata/filter.ts`), Pinecone treats a missing field as non-matching,
 * so pushing them down would silently delete every unlabelled chunk from the
 * result. `contains`/`startsWith`/`exists`/`notExists` have no Pinecone
 * equivalent at all.
 */
function translateClause(clause: MetadataFilterClause): PineconeFilter | null {
  const field = typeof clause.field === 'string' ? clause.field.trim() : '';
  if (!field || LIST_FIELDS.has(field)) return null;
  const op = SERVER_OPS[clause.op];
  if (!op || clause.value === undefined) return null;

  if (ORDERING_OPS.has(clause.op)) {
    // Only the numeric fields order the same way on both sides; on a string
    // field Pinecone matches nothing while RAGLab coerces and compares.
    if (!NUMERIC_FIELDS.has(field)) return null;
    if (typeof clause.value === 'boolean' || Array.isArray(clause.value)) return null;
    const n = typeof clause.value === 'number' ? clause.value : Number(String(clause.value).trim());
    if (!Number.isFinite(n)) return null;
    return { [field]: { [op]: n } };
  }

  if (clause.op === 'in') {
    if (!Array.isArray(clause.value) || clause.value.length === 0) return null;
    const items: PineconeScalar[] = [];
    for (const entry of clause.value) {
      const scalar = pushableScalar(field, entry);
      if (scalar === undefined) return null;
      items.push(scalar);
    }
    return { [field]: { [op]: items } };
  }

  const scalar = pushableScalar(field, clause.value);
  if (scalar === undefined) return null;
  return { [field]: { [op]: scalar } };
}

interface TranslatedFilter {
  filter: PineconeFilter | null;
  /** Clauses that have to be re-checked (or checked for the first time) locally. */
  unsupported: MetadataFilterClause[];
}

export function translateFilter(filter: MetadataFilter | undefined): TranslatedFilter {
  const clauses = (filter?.clauses ?? []).filter((clause) => clause && clause.enabled);
  if (clauses.length === 0) return { filter: null, unsupported: [] };

  const translated: PineconeFilter[] = [];
  const unsupported: MetadataFilterClause[] = [];
  for (const clause of clauses) {
    const one = translateClause(clause);
    if (one) translated.push(one);
    else unsupported.push(clause);
  }

  if (translated.length === 0) return { filter: null, unsupported };

  if (filter?.combinator === 'or') {
    // An OR is only pushable in full: sending a subset of the branches would
    // exclude rows matching exactly the branch that was left out.
    if (unsupported.length > 0) return { filter: null, unsupported };
    return { filter: translated.length === 1 ? translated[0] : { $or: translated }, unsupported };
  }

  // An AND may be pushed down partially — a subset of conjuncts is always a
  // superset of the true result, which the client-side pass then narrows.
  return { filter: translated.length === 1 ? translated[0] : { $and: translated }, unsupported };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

function timeoutSignal(ms: number): AbortSignal | undefined {
  const ctor = typeof AbortSignal !== 'undefined' ? AbortSignal : undefined;
  return ctor && typeof ctor.timeout === 'function' ? ctor.timeout(ms) : undefined;
}

/**
 * Pinecone-backed vector store.
 *
 * RAGLab uses ONE Pinecone index for the whole deployment and ONE namespace per
 * experiment. It never creates an index per experiment: index creation is a
 * slow, quota-limited, billable control-plane operation, whereas namespaces are
 * free, instant, and deletable in a single call — which is exactly what an
 * ephemeral experiment needs.
 */
export class PineconeVectorStore implements VectorStore {
  readonly descriptor: ProviderDescriptor;

  /** Degradation notes, deduped. Surfaced by the retrieval inspector. */
  readonly notes: string[] = [];

  private readonly apiKey: string;
  private readonly indexName: string;
  private description: Promise<IndexDescription> | null = null;

  constructor(opts: { apiKey: string; indexName: string; descriptor?: ProviderDescriptor }) {
    const apiKey = opts.apiKey?.trim() ?? '';
    const indexName = opts.indexName?.trim() ?? '';
    if (!apiKey) throw new Error('Pinecone is not configured: PINECONE_API_KEY is missing.');
    if (!indexName) throw new Error('Pinecone is not configured: PINECONE_INDEX is missing.');
    this.apiKey = apiKey;
    this.indexName = indexName;
    this.descriptor = opts.descriptor ?? {
      ...pineconeDescriptor({ pineconeApiKey: apiKey, pineconeIndex: indexName }),
      available: true,
      unavailableReason: undefined,
    };
  }

  /**
   * Records a degradation once. Also warns to the console, because a caller
   * holding only the `VectorStore` interface cannot see `notes` and a silently
   * degraded filter is exactly the kind of thing RAGLab exists to expose. The
   * message carries field names, operator names and counts only — never
   * document text, never metadata values, never the key.
   */
  private note(message: string): void {
    if (this.notes.includes(message)) return;
    this.notes.push(message);
    console.warn(`[raglab:pinecone] ${message}`);
  }

  private headers(): Record<string, string> {
    return {
      'Api-Key': this.apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Pinecone-API-Version': API_VERSION,
    };
  }

  /**
   * Reads the error body for a usable message. Only the provider's own message
   * is surfaced, truncated — request bodies (which contain chunk text) and the
   * request headers (which contain the key) are never echoed.
   */
  private async failure(operation: string, res: Response): Promise<Error> {
    let detail = '';
    try {
      const body: unknown = await res.json();
      if (body && typeof body === 'object') {
        const record = body as Record<string, unknown>;
        const message = record.message ?? record.error;
        if (typeof message === 'string') detail = excerpt(message, 160);
      }
    } catch {
      // A non-JSON error body (an HTML gateway page, say) carries nothing worth
      // repeating; the status code is the signal.
    }
    return new Error(`Pinecone ${operation} failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}.`);
  }

  private async request(url: string, body: unknown, operation: string): Promise<Response> {
    const res = await fetch(url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: timeoutSignal(REQUEST_TIMEOUT_MS),
    }).catch((e: unknown) => {
      throw new Error(`Pinecone ${operation} could not reach the API: ${e instanceof Error ? e.message : 'network error'}.`);
    });
    return res;
  }

  /**
   * The data plane lives on a per-index host that has to be looked up once on
   * the control plane. Cached as a promise so concurrent callers share a single
   * lookup; cleared on failure so a transient outage does not poison the store.
   */
  private describeIndex(): Promise<IndexDescription> {
    if (this.description) return this.description;
    const pending = (async (): Promise<IndexDescription> => {
      const url = `${CONTROL_PLANE}/indexes/${encodeURIComponent(this.indexName)}`;
      const res = await fetch(url, { method: 'GET', headers: this.headers(), signal: timeoutSignal(REQUEST_TIMEOUT_MS) }).catch(
        (e: unknown) => {
          throw new Error(`Pinecone index lookup could not reach the API: ${e instanceof Error ? e.message : 'network error'}.`);
        },
      );
      if (res.status === 404) {
        throw new Error(`Pinecone index "${this.indexName}" does not exist. Create it, or clear PINECONE_INDEX to stay local.`);
      }
      if (!res.ok) throw await this.failure('index lookup', res);

      const body = (await res.json()) as { host?: unknown; metric?: unknown; dimension?: unknown };
      const host = typeof body.host === 'string' ? body.host.replace(/^https?:\/\//, '').replace(/\/+$/, '') : '';
      if (!host) throw new Error(`Pinecone did not report a host for index "${this.indexName}".`);
      const metric =
        body.metric === 'dotproduct' || body.metric === 'euclidean' ? body.metric : ('cosine' as const);
      return {
        host: `https://${host}`,
        metric,
        dimension: typeof body.dimension === 'number' && Number.isFinite(body.dimension) ? body.dimension : null,
      };
    })();
    this.description = pending;
    pending.catch(() => {
      // Only clear the slot this attempt owns: a retry may already have
      // installed a newer lookup by the time this rejection is handled.
      if (this.description === pending) this.description = null;
    });
    return pending;
  }

  /**
   * Pinecone reports a raw similarity whose range depends on the index metric.
   * RAGLab's thresholds are all expressed in [0,1], so every metric is mapped
   * into that range — monotonically in each case, so the ranking Pinecone
   * produced is never rearranged. The mapping is *not* metric-preserving: only
   * a cosine index yields the same number the in-memory store would, which is
   * why the other two metrics record a note.
   */
  private normalizeScore(raw: number, metric: IndexDescription['metric']): number {
    if (!Number.isFinite(raw)) return 0;
    if (metric === 'cosine') return toUnitScore(raw);
    if (metric === 'euclidean') {
      this.note(
        'Index metric is euclidean: Pinecone returns a squared distance, which RAGLab maps to 1/(1+d) for display and thresholds. The ordering is exact, but the number is not a similarity — a minScore tuned against the in-memory (cosine) store will not mean the same thing here.',
      );
      // Smaller is better, so the mapping is decreasing; clamped at 0 because a
      // distance is never negative.
      return 1 / (1 + Math.max(0, raw));
    }
    this.note(
      'Index metric is dotproduct: Pinecone returns an unbounded inner product, which RAGLab clamps to [0,1] for display and thresholds. Ranking is unaffected; absolute scores are not comparable with the local store, and any score outside [0,1] displays as its nearest bound.',
    );
    return clamp(raw, 0, 1);
  }

  async upsert(namespace: string, vectors: VectorRecord[]): Promise<void> {
    const ns = requireNamespace(namespace);
    if (!vectors || vectors.length === 0) return;
    const { host, dimension } = await this.describeIndex();

    // The whole batch is validated before anything is sent: a half-applied
    // upsert would leave the namespace in a state no caller can reason about,
    // and remotely there is no way to roll it back.
    const droppedKeys = new Set<string>();
    let truncatedTexts = 0;
    const payload = vectors.map((record) => {
      const id = (record?.id ?? '').trim();
      if (id.length === 0) throw new Error('Every vector record needs a non-empty id.');
      const values = record?.values;
      if (!Array.isArray(values) || values.length === 0) {
        throw new Error(`Vector "${id}" has no values; nothing to index.`);
      }
      for (const v of values) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          // JSON.stringify turns NaN into null, so without this the request
          // would fail remotely with an opaque 400 instead of naming the vector.
          throw new Error(`Vector "${id}" contains a non-finite value; the embedding provider returned NaN or Infinity.`);
        }
      }
      if (dimension !== null && values.length !== dimension) {
        throw new Error(
          `Vector dimension mismatch: index "${this.indexName}" holds ${dimension}-dimensional vectors but "${id}" is ${values.length}-dimensional. ` +
            'This usually means the embedding provider changed without reindexing — delete the namespace and index again.',
        );
      }

      const { metadata, dropped } = toPineconeMetadata(record.metadata ?? {});
      for (const key of dropped) droppedKeys.add(key);

      if (typeof record.text === 'string' && record.text.length > 0) {
        const { text, truncated } = truncateToBytes(record.text, MAX_TEXT_BYTES);
        if (truncated) truncatedTexts += 1;
        metadata[TEXT_KEY] = text;
      }
      return { id, values: values.slice(), metadata };
    });

    if (truncatedTexts > 0) {
      this.note(
        `${truncatedTexts} chunk(s) had their text truncated to ${MAX_TEXT_BYTES} bytes to fit Pinecone's 40 KB per-vector metadata limit. Retrieved context for those chunks is shorter than the chunk itself.`,
      );
    }
    if (droppedKeys.size > 0) {
      const names = Array.from(droppedKeys).slice(0, 8).join(', ');
      this.note(
        `${droppedKeys.size} metadata key(s) were not sent to Pinecone (${excerpt(names, 120)}${droppedKeys.size > 8 ? ', …' : ''}). RAGLab only transmits the metadata fields it defines, plus custom.* keys, with scalar or string-list values — a filter on any other key will match nothing here.`,
      );
    }

    for (let i = 0; i < payload.length; i += UPSERT_BATCH) {
      const batch = payload.slice(i, i + UPSERT_BATCH);
      const res = await this.request(`${host}/vectors/upsert`, { vectors: batch, namespace: ns }, 'upsert');
      if (!res.ok) throw await this.failure('upsert', res);
    }
  }

  async search(namespace: string, query: SearchQuery): Promise<SearchResult[]> {
    const ns = requireNamespace(namespace);
    if (!query.vector || query.vector.length === 0) {
      throw new Error(
        'Pinecone search requires a query vector. Keyword-only retrieval is handled by the BM25 index, not by the vector store.',
      );
    }
    for (const v of query.vector) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new Error(
          'The query vector contains a non-finite value; the embedding provider returned NaN or Infinity for this query.',
        );
      }
    }
    const { host, metric, dimension } = await this.describeIndex();
    if (dimension !== null && query.vector.length !== dimension) {
      throw new Error(
        `Query vector dimension mismatch: index "${this.indexName}" holds ${dimension}-dimensional vectors but the query is ${query.vector.length}-dimensional. ` +
          'The query was embedded with a different model than the index.',
      );
    }

    const topK = Number.isFinite(query.topK) && query.topK > 0 ? Math.floor(query.topK) : 0;
    if (topK === 0) return [];

    const { filter, unsupported } = translateFilter(query.filter);
    const needsClientFilter = (query.filter?.clauses ?? []).some((clause) => clause && clause.enabled);
    // Over-fetch only when the server-side filter is weaker than the real one:
    // anything the client pass removes has to be replaced from somewhere.
    const fetchK = unsupported.length > 0 ? Math.min(topK * 4, MAX_TOP_K) : Math.min(topK, MAX_TOP_K);
    if (unsupported.length > 0) {
      const ops = Array.from(new Set(unsupported.map((clause) => clause.op))).join(', ');
      const pushed =
        filter === null
          ? 'No part of the filter could be pushed down, so Pinecone ranked the whole namespace'
          : 'Part of the filter was pushed down';
      this.note(
        `Pinecone cannot express ${ops} over these fields, so ${unsupported.length} clause(s) were applied locally ` +
          `after the query. ${pushed} and RAGLab over-fetched ${fetchK} candidate(s) to compensate; if more than ` +
          `${fetchK} rows satisfy the pushed-down part of the filter, matching chunks can still be missed.`,
      );
    }
    if (topK > MAX_TOP_K) {
      this.note(
        `topK ${topK} exceeds Pinecone's limit of ${MAX_TOP_K} matches per query when metadata is included, so at most ${MAX_TOP_K} results can come back.`,
      );
    }

    const res = await this.request(
      `${host}/query`,
      {
        vector: query.vector,
        topK: fetchK,
        namespace: ns,
        filter: filter ?? undefined,
        includeMetadata: true,
        includeValues: Boolean(query.includeValues),
      },
      'query',
    );
    if (!res.ok) throw await this.failure('query', res);

    const body = (await res.json()) as { matches?: QueryMatch[] };
    const matches = Array.isArray(body.matches) ? body.matches : [];

    const out: { result: SearchResult; raw: number }[] = [];
    for (const match of matches) {
      if (!match || typeof match.id !== 'string') continue;
      const metadata = { ...(match.metadata ?? {}) };
      const text = typeof metadata[TEXT_KEY] === 'string' ? (metadata[TEXT_KEY] as string) : undefined;
      // The text key is an implementation detail of this store; callers see it
      // on `result.text`, exactly as they do from the in-memory store.
      delete metadata[TEXT_KEY];

      // The full filter is re-applied locally regardless of what was pushed
      // down, so Pinecone and the in-memory store answer identically.
      if (needsClientFilter && query.filter && !matchesFilter(unflattenMetadata(metadata), query.filter)) continue;

      const raw = typeof match.score === 'number' && Number.isFinite(match.score) ? match.score : 0;
      const score = this.normalizeScore(raw, metric);
      if (typeof query.minScore === 'number' && Number.isFinite(query.minScore) && score < query.minScore) continue;

      out.push({
        raw,
        result: {
          id: match.id,
          score,
          metadata,
          text,
          values: query.includeValues && Array.isArray(match.values) ? match.values : undefined,
        },
      });
    }

    // Sorted on the raw metric rather than the rescaled score: clamping a
    // dotproduct index would otherwise flatten the top of the ranking.
    const ascending = metric === 'euclidean';
    out.sort((a, b) => (ascending ? a.raw - b.raw : b.raw - a.raw) || a.result.id.localeCompare(b.result.id));
    return out.slice(0, topK).map((entry) => entry.result);
  }

  /**
   * Deletes every vector in the experiment's namespace.
   *
   * This is the experiment-expiry path. Pinecone expires nothing on its own —
   * a namespace lives, and bills, until someone deletes it — so RAGLab owns the
   * whole lifecycle and this call has to succeed even when the state is not
   * what we expect. A 404 means the namespace is already gone, which is the
   * outcome the caller asked for, so it counts as success and keeps the call
   * idempotent.
   */
  async deleteNamespace(namespace: string): Promise<void> {
    const ns = typeof namespace === 'string' ? namespace.trim() : '';
    if (ns.length === 0) return;
    const { host } = await this.describeIndex();
    const res = await this.request(`${host}/vectors/delete`, { deleteAll: true, namespace: ns }, 'namespace delete');
    if (res.ok || res.status === 404) return;
    throw await this.failure('namespace delete', res);
  }

  async stats(namespace: string): Promise<{ count: number; dimensions: number | null }> {
    const ns = requireNamespace(namespace);
    const { host, dimension } = await this.describeIndex();
    const res = await this.request(`${host}/describe_index_stats`, {}, 'stats');
    if (res.status === 404) return { count: 0, dimensions: dimension };
    if (!res.ok) throw await this.failure('stats', res);

    const body = (await res.json()) as {
      namespaces?: Record<string, { vectorCount?: number; vector_count?: number }>;
      dimension?: number;
    };
    // A namespace that has never been written to is simply absent from the map,
    // which is a count of zero rather than an error.
    const entry = body.namespaces?.[ns];
    const rawCount = entry?.vectorCount ?? entry?.vector_count;
    const count = typeof rawCount === 'number' && Number.isFinite(rawCount) ? rawCount : 0;
    const dimensions = typeof body.dimension === 'number' && Number.isFinite(body.dimension) ? body.dimension : dimension;
    return { count, dimensions };
  }
}
