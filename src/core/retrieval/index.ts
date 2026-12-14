import type {
  AnswerRun,
  AssembledContext,
  Chunk,
  ChunkMetadata,
  ContextTemplate,
  Diagnostic,
  EmbeddingProvider,
  InjectionFinding,
  LLMProvider,
  RerankCandidate,
  RerankResult,
  Reranker,
  RetrievalConfig,
  RetrievalRun,
  RetrievedChunk,
  SearchResult,
  TraceEvent,
  TraceStage,
  VectorStore,
} from '@/core/types';
import { DEFAULT_RETRIEVAL, EMPTY_FILTER, diagnostic } from '@/core/types';
import { applyFilter, describeFilter, flattenMetadata, unflattenMetadata } from '@/core/metadata';
import { assembleContext } from '@/core/context';
import { scanForInjection } from '@/core/security/injection';
import { maskSecret } from '@/core/security/sanitize';
import { clamp } from '@/core/util/stats';
import { runId, seqId } from '@/core/util/ids';
import { collapseWhitespace, contentTerms, excerpt, jaccard, stem, trigrams } from '@/core/util/text';
import { Bm25Index, type Bm25Hit } from './keyword';
import { BM25_SCORE_NOTE, RRF_NOTE, WEIGHTED_FUSION_NOTE, reciprocalRankFusion, weightedFusion } from './fusion';
import { buildFunnel, type FunnelStageInput } from './funnel';

/**
 * The retrieval pipeline.
 *
 * Its contract with the rest of RAGLab is not "return the best chunks" but
 * "return everything that was considered, in the order it was considered, with
 * the reason each loser lost". Nothing is silently discarded: a chunk that the
 * threshold rejected, that the reranker demoted, that deduplication collapsed
 * or that the token budget squeezed out is still present in `run.results`, with
 * `includedInContext: false` and a specific `exclusionReason`.
 */

export interface RetrievalDeps {
  embedding: EmbeddingProvider;
  store: VectorStore;
  reranker?: Reranker;
}

export interface RetrievalArgs {
  query: string;
  /** The full chunk set — needed for funnel counts and for the BM25 index. */
  chunks: Chunk[];
  namespace: string;
  config: RetrievalConfig;
  contextTemplate: ContextTemplate;
  deps: RetrievalDeps;
  onEvent?: (e: TraceEvent) => void;
  signal?: AbortSignal;
}

/** The contract shape: the generator is supplied alongside the retrieval args. */
export interface AnswerArgs extends RetrievalArgs {
  llm: LLMProvider;
}

/**
 * The shape `RagEngine` uses, where the generator travels inside `deps` next to
 * the embedding provider and the store. `runAnswer` accepts both and resolves
 * whichever is present, so neither call site has to restate the other's layout.
 */
export interface AnswerArgsWithDepsLLM extends RetrievalArgs {
  llm?: LLMProvider;
  deps: RetrievalDeps & { llm?: LLMProvider };
}

/** Over-fetch factor per hybrid arm. See `armBudget`. */
const HYBRID_OVERFETCH_FACTOR = 3;
const HYBRID_MIN_OVERFETCH = 20;
/** Trigram Jaccard above which two chunks are treated as the same passage. */
const NEAR_DUPLICATE_JACCARD = 0.85;
/** A metadata filter that removes more than this fraction is worth flagging. */
const FILTER_REMOVED_MOST = 0.9;
const QUERY_VECTOR_PREVIEW_DIMS = 16;

// ---------------------------------------------------------------------------
// Small isomorphic helpers
// ---------------------------------------------------------------------------

const now = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

const round = (ms: number): number => Math.round(ms * 100) / 100;

/**
 * Provider errors are quoted verbatim into diagnostics and into the answer
 * text, and a failing HTTP client is exactly the kind of thing that puts the
 * credential it just used into its own message. Anything that looks like a key,
 * a bearer token or a `key=value` credential is masked before the string is
 * allowed any further — `maskSecret` keeps enough prefix to identify *which*
 * key is misconfigured without reproducing it.
 */
function redactCredentials(message: string): string {
  return message
    .replace(/\b(?:sk|pk|rk|api|key|tok|ghp|xox[abprs])[-_][A-Za-z0-9_-]{12,}/gi, (match) => maskSecret(match))
    .replace(
      /\b(bearer|basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi,
      (_match, scheme: string, token: string) => `${scheme} ${maskSecret(token)}`,
    )
    .replace(
      /((?:api[-_]?key|apikey|access[-_]?token|auth[-_]?token|token|secret|password|authorization)["']?\s*[=:]\s*)(["']?)([^\s"'&,]{6,})\2/gi,
      (_match, prefix: string, quote: string, value: string) => `${prefix}${quote}${maskSecret(value)}${quote}`,
    );
}

/**
 * An error rendered short enough for a diagnostic and scrubbed of credentials.
 * The excerpt cap also bounds how much of a prompt or a chunk an echoing
 * provider error can drag into the UI.
 */
const errorMessage = (e: unknown): string =>
  excerpt(redactCredentials(e instanceof Error ? e.message : String(e)), 200);

const positiveInt = (value: number, fallback: number): number =>
  Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;

/**
 * Scores arriving from a provider are not trusted to be numbers. A NaN sorts
 * arbitrarily, compares false against every threshold and would be rendered as
 * a score the user could not distinguish from a real one.
 */
const finiteScore = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

/** The same check where the absence of a score is meaningful and must survive. */
const optionalScore = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** Largest finite value in a list, without spreading it across the argument stack. */
function maxOf(values: number[]): number | null {
  let best: number | null = null;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    if (best === null || value > best) best = value;
  }
  return best;
}

const MODES = new Set<RetrievalConfig['mode']>(['vector', 'keyword', 'hybrid']);
const FUSION_METHODS = new Set<RetrievalConfig['fusion']>(['rrf', 'weighted']);

/**
 * A copy of the filter deep enough that nothing the caller does to its own
 * config afterwards can rewrite the snapshot on a finished run.
 */
function snapshotFilter(filter: RetrievalConfig['filter'] | undefined): RetrievalConfig['filter'] {
  if (!filter) return { ...EMPTY_FILTER, clauses: [] };
  return {
    combinator: filter.combinator === 'or' ? 'or' : 'and',
    clauses: (Array.isArray(filter.clauses) ? filter.clauses : []).map((clause) => ({ ...clause })),
  };
}

/**
 * The configuration actually used. Values are snapshotted onto the run so the
 * inspector can never show numbers from a configuration the user has since
 * changed, and out-of-range or non-finite inputs are replaced by defaults here
 * rather than being allowed to turn into NaN scores three stages later.
 */
function effectiveConfig(config: RetrievalConfig | undefined): RetrievalConfig {
  const source = config ?? DEFAULT_RETRIEVAL;
  return {
    ...source,
    // An unrecognised mode would otherwise fall through to the hybrid branch and
    // silently run a pipeline the user never selected.
    mode: MODES.has(source.mode) ? source.mode : DEFAULT_RETRIEVAL.mode,
    fusion: FUSION_METHODS.has(source.fusion) ? source.fusion : DEFAULT_RETRIEVAL.fusion,
    topK: positiveInt(source.topK, DEFAULT_RETRIEVAL.topK),
    similarityThreshold: Number.isFinite(source.similarityThreshold)
      ? clamp(source.similarityThreshold, 0, 1)
      : DEFAULT_RETRIEVAL.similarityThreshold,
    metadataFilterEnabled: Boolean(source.metadataFilterEnabled),
    rerankEnabled: Boolean(source.rerankEnabled),
    dedupeNearDuplicates: Boolean(source.dedupeNearDuplicates),
    rerankTopN: positiveInt(source.rerankTopN, DEFAULT_RETRIEVAL.rerankTopN),
    hybridAlpha: Number.isFinite(source.hybridAlpha) ? clamp(source.hybridAlpha, 0, 1) : DEFAULT_RETRIEVAL.hybridAlpha,
    rrfK: Number.isFinite(source.rrfK) && source.rrfK > 0 ? source.rrfK : DEFAULT_RETRIEVAL.rrfK,
    maxContextChunks: positiveInt(source.maxContextChunks, DEFAULT_RETRIEVAL.maxContextChunks),
    maxContextTokens: positiveInt(source.maxContextTokens, DEFAULT_RETRIEVAL.maxContextTokens),
    filter: snapshotFilter(source.filter),
  };
}

/**
 * The caveats that apply to the `fusedScore` column for a given mode.
 *
 * Every mode except plain vector shows a number that was rescaled against the
 * best result of this one query, so the column reads 0..1 everywhere and means
 * something different in each mode. Saying so is the whole point: a user
 * comparing fused scores between two runs is comparing two different rulers.
 */
function scoreScaleNotes(config: RetrievalConfig): string[] {
  if (config.mode === 'keyword') return [BM25_SCORE_NOTE];
  if (config.mode !== 'hybrid') return [];
  return [config.fusion === 'weighted' ? WEIGHTED_FUSION_NOTE : RRF_NOTE];
}

function makeEmitter(start: number, onEvent?: (e: TraceEvent) => void) {
  return (
    stage: TraceStage,
    label: string,
    startedAt: number,
    status: TraceEvent['status'],
    detail?: Record<string, unknown>,
  ): number => {
    const durationMs = Math.max(0, now() - startedAt);
    onEvent?.({
      id: seqId('ev'),
      stage,
      label,
      tOffsetMs: Math.max(0, round(startedAt - start)),
      durationMs: round(durationMs),
      status,
      detail,
    });
    return round(durationMs);
  };
}

/**
 * Which of the user's query terms appear in a chunk. Stems both sides so that
 * `leave` matches `leaves`, but reports the surface form the user typed, which
 * is what the UI highlights.
 */
function makeTermMatcher(query: string): (text: string) => string[] {
  const stems = new Map<string, string>();
  for (const term of contentTerms(query)) {
    const stemmed = stem(term);
    if (!stems.has(stemmed)) stems.set(stemmed, term);
  }
  return (text: string): string[] => {
    if (stems.size === 0 || !text) return [];
    const present = new Set(contentTerms(text).map(stem));
    const out: string[] = [];
    for (const [stemmed, surface] of stems) if (present.has(stemmed)) out.push(surface);
    return out;
  };
}

/**
 * Hybrid arms are over-fetched before fusion because fusion cares about the
 * *union* of the two rankings: a chunk at keyword rank 12 that the vector arm
 * also liked can legitimately finish in the fused top 5, and it can only do
 * that if rank 12 was fetched in the first place. Fetching exactly topK per arm
 * would reduce hybrid retrieval to "whatever both arms already agreed on".
 */
const armBudget = (topK: number): number => Math.max(HYBRID_MIN_OVERFETCH, topK * HYBRID_OVERFETCH_FACTOR);

const searchLabel = (mode: RetrievalConfig['mode']): string =>
  mode === 'keyword' ? 'Retrieved (BM25)' : mode === 'hybrid' ? 'Retrieved (fused)' : 'Retrieved (vector)';

// ---------------------------------------------------------------------------
// Working candidate — a RetrievedChunk before its final rank is known
// ---------------------------------------------------------------------------

interface Candidate {
  chunkId: string;
  text: string;
  metadata: ChunkMetadata;
  vectorScore?: number;
  keywordScore?: number;
  fusedScore: number;
  rerankScore?: number;
  rankBeforeRerank?: number;
  rerankRationale?: string;
  matchedTerms: string[];
  injectionFindings: InjectionFinding[];
  included: boolean;
  exclusionReason?: string;
  /** Set by deduplication; resolved to a rank once final ranks are assigned. */
  duplicateOf?: { chunkId: string; similarity: number };
  /** Position in the ordering that existed before reranking, 1-based. */
  preRank: number;
}

const toRetrieved = (c: Candidate, rank: number): RetrievedChunk => ({
  chunkId: c.chunkId,
  rank,
  text: c.text,
  metadata: c.metadata,
  vectorScore: c.vectorScore,
  keywordScore: c.keywordScore,
  fusedScore: c.fusedScore,
  rerankScore: c.rerankScore,
  finalScore: c.rerankScore ?? c.fusedScore,
  rankBeforeRerank: c.rankBeforeRerank,
  rerankRationale: c.rerankRationale,
  includedInContext: c.included,
  exclusionReason: c.exclusionReason,
  matchedTerms: c.matchedTerms,
  injectionFindings: c.injectionFindings,
});

// ---------------------------------------------------------------------------
// runRetrieval
// ---------------------------------------------------------------------------

export async function runRetrieval(args: RetrievalArgs): Promise<RetrievalRun> {
  const started = now();
  const emit = makeEmitter(started, args.onEvent);
  const config = effectiveConfig(args.config);
  const chunks = Array.isArray(args.chunks) ? args.chunks : [];
  const rawQuery = typeof args.query === 'string' ? args.query : '';
  const query = rawQuery.trim();
  const diagnostics: Diagnostic[] = [];
  const matchedTermsFor = makeTermMatcher(query);
  const timings = { embedMs: 0, filterMs: 0, searchMs: 0, rerankMs: 0, contextMs: 0, totalMs: 0 };

  // The namespace is the experiment isolation boundary: it is what keeps one
  // experiment's vectors out of another's results. A blank one would either be
  // rejected by the store or, in a store that defaults it, quietly search a
  // shared bucket — so the vector arm is not attempted without one.
  const namespace = typeof args.namespace === 'string' ? args.namespace.trim() : '';
  if (namespace.length === 0) {
    diagnostics.push(
      diagnostic(
        'retrieval.missing_namespace',
        'error',
        'No namespace (experiment id) was supplied, so the vector store was not queried at all — searching without one risks returning another experiment\'s chunks. Keyword retrieval, which runs over the chunks passed in, is unaffected.',
        'retrieval',
      ),
    );
  }

  // Whatever the mode does to the score column, say so on the run itself.
  for (const note of scoreScaleNotes(config)) {
    diagnostics.push(
      diagnostic('retrieval.fusion_scores_not_comparable', 'info', note, 'retrieval', {
        mode: config.mode,
        fusion: config.mode === 'hybrid' ? config.fusion : undefined,
        alpha: config.mode === 'hybrid' && config.fusion === 'weighted' ? config.hybridAlpha : undefined,
      }),
    );
  }

  if (chunks.length === 0) {
    diagnostics.push(
      diagnostic(
        'retrieval.no_chunks',
        'warn',
        'Nothing is indexed for this experiment, so retrieval has nothing to search. Add a document and index it before querying.',
        'retrieval',
      ),
    );
  }
  if (query.length === 0) {
    diagnostics.push(
      diagnostic('retrieval.empty_query', 'warn', 'The query is empty, so there is nothing to match against.', 'retrieval'),
    );
  }

  // Provider ids are read once, defensively: they are quoted inside the very
  // error paths that handle a missing or broken provider, and a second
  // TypeError raised from a catch block would escape uncaught.
  const embeddingId = args.deps?.embedding?.descriptor?.id ?? 'unknown embedding provider';
  const storeId = args.deps?.store?.descriptor?.id ?? 'unknown vector store';

  // --- 1. query embedding -------------------------------------------------
  let queryVector: number[] | null = null;
  let embeddingFailed: string | null = null;
  const embedStart = now();
  if (config.mode === 'keyword') {
    emit('query-embed', 'Skipped — keyword mode matches terms directly', embedStart, 'skipped', { mode: config.mode });
  } else if (query.length === 0) {
    emit('query-embed', 'Skipped — the query is empty', embedStart, 'skipped');
  } else {
    try {
      queryVector = await args.deps.embedding.embed(query);
      timings.embedMs = emit('query-embed', 'Embedded the query', embedStart, 'ok', {
        provider: embeddingId,
        dimensions: queryVector.length,
      });
    } catch (e) {
      timings.embedMs = emit('query-embed', 'Query embedding failed', embedStart, 'error', {
        provider: embeddingId,
        error: errorMessage(e),
      });
      if (config.mode === 'hybrid') {
        // Hybrid still has a keyword arm, and half a retrieval with a warning
        // beats no retrieval at all — the funnel says which arm is missing.
        embeddingFailed = errorMessage(e);
        diagnostics.push(
          diagnostic(
            'retrieval.embedding_failed',
            'error',
            `The query could not be embedded (${embeddingId}): ${embeddingFailed}. This hybrid run fell back to the BM25 arm alone, so its ranking is keyword-only.`,
            'retrieval',
            { provider: embeddingId },
          ),
        );
      } else {
        // In vector mode there is no second arm, so there is no run to inspect;
        // failing loudly beats returning an empty funnel that looks like a
        // retrieval result.
        throw new Error(`Query embedding failed (${embeddingId}): ${errorMessage(e)}`);
      }
    }
  }

  // --- 2. metadata filter -------------------------------------------------
  const filterStart = now();
  const filterActive = config.metadataFilterEnabled && (config.filter.clauses ?? []).some((c) => c?.enabled);
  const { kept: candidatePool, removed: filteredOut } = applyFilter(chunks, config.filter, config.metadataFilterEnabled);
  const filterDescription = describeFilter(config.filter);
  timings.filterMs = emit(
    'filter',
    filterActive ? 'Applied the metadata filter' : 'No metadata filter',
    filterStart,
    filterActive ? 'ok' : 'skipped',
    { filter: filterDescription, kept: candidatePool.length, removed: filteredOut.length },
  );

  if (filterActive && chunks.length > 0) {
    const removedRatio = filteredOut.length / chunks.length;
    if (removedRatio > FILTER_REMOVED_MOST) {
      diagnostics.push(
        diagnostic(
          'retrieval.filter_removed_most',
          'warn',
          `The metadata filter (${filterDescription}) removed ${(removedRatio * 100).toFixed(1)}% of chunks — ${filteredOut.length} of ${chunks.length}, leaving ${candidatePool.length} searchable. If that is not deliberate, check the field names and values against what the chunks actually carry.`,
          'retrieval',
          {
            filter: filterDescription,
            removed: filteredOut.length,
            total: chunks.length,
            remaining: candidatePool.length,
            removedPercent: Number((removedRatio * 100).toFixed(1)),
          },
        ),
      );
    }
  }

  if (candidatePool.length > 0 && config.topK > candidatePool.length) {
    diagnostics.push(
      diagnostic(
        'retrieval.topk_exceeds_corpus',
        'info',
        `topK is ${config.topK} but only ${candidatePool.length} chunk${candidatePool.length === 1 ? ' is' : 's are'} available${filterActive ? ' after metadata filtering' : ''}, so at most ${candidatePool.length} can be returned.`,
        'retrieval',
        { topK: config.topK, available: candidatePool.length, filtered: filterActive },
      ),
    );
  }

  // --- 3. search ----------------------------------------------------------
  const searchStart = now();
  const chunkById = new Map<string, Chunk>(candidatePool.map((c) => [c.id, c]));
  const allChunkById = new Map<string, Chunk>(chunks.map((c) => [c.id, c]));

  let searchFailure: string | null = embeddingFailed;

  const runVectorArm = async (topK: number): Promise<SearchResult[]> => {
    if (!queryVector || queryVector.length === 0 || topK <= 0) return [];
    // No namespace, no vector search: see the diagnostic raised above.
    if (namespace.length === 0) return [];
    try {
      // The filter goes down into the store as well as being counted above, so
      // it is genuinely enforced rather than merely reported. `minScore` is
      // deliberately NOT passed: the similarity threshold is applied as its own
      // funnel stage so the drops can be counted and explained.
      const hits = await args.deps.store.search(namespace, {
        vector: queryVector,
        // The store only needs the text in modes where it may run its own
        // lexical matching; a vector-mode query has no reason to ship the
        // user's question to an external service twice.
        text: config.mode === 'vector' ? undefined : query,
        topK,
        filter: filterActive ? config.filter : undefined,
        includeValues: false,
      });
      return Array.isArray(hits) ? hits : [];
    } catch (e) {
      // A store that rejects the query (stale dimensions, an expired namespace,
      // a network failure) must not take the whole run down: the funnel, the
      // filter counts and — in hybrid mode — the keyword arm are still real.
      searchFailure = errorMessage(e);
      diagnostics.push(
        diagnostic(
          'retrieval.search_failed',
          'error',
          `The vector store (${storeId}) could not answer the query: ${searchFailure}. ${
            config.mode === 'hybrid'
              ? 'This hybrid run kept only its BM25 arm, so its ranking is keyword-only.'
              : 'No vector results are available for this run.'
          }`,
          'retrieval',
          { store: storeId, namespace: namespace.length > 0 },
        ),
      );
      return [];
    }
  };

  const runKeywordArm = (topK: number): Bm25Hit[] => {
    if (query.length === 0 || topK <= 0) return [];
    // Built over the *filtered* chunks so both arms search the same corpus.
    const index = new Bm25Index(candidatePool.map((c) => ({ id: c.id, text: c.text })));
    return index.search(query, topK);
  };

  let vectorHits: SearchResult[] = [];
  let keywordHits: Bm25Hit[] = [];
  let fusedIds: { id: string; fusedScore: number }[] = [];
  let searchDetail = '';

  if (config.mode === 'vector') {
    vectorHits = await runVectorArm(config.topK);
    // A rescaled cosine is already a 0..1 score; there is no second list to
    // reconcile it with, so the fused score is simply the similarity.
    fusedIds = vectorHits.map((h) => ({ id: h.id, fusedScore: finiteScore(h.score) }));
    searchDetail = searchFailure ? `vector top ${config.topK} — the store returned an error` : `vector top ${config.topK}`;
  } else if (config.mode === 'keyword') {
    keywordHits = runKeywordArm(config.topK);
    const best = finiteScore(keywordHits[0]?.score);
    // Divided by the best score rather than min-max normalized: with a single
    // list, min-max would force the worst hit to exactly 0.000, which reads as
    // "no match" for a chunk that did in fact match. The ratio is only
    // meaningful inside this query — BM25_SCORE_NOTE says so on the run.
    fusedIds = keywordHits.map((h) => ({ id: h.id, fusedScore: best > 0 ? finiteScore(h.score) / best : 0 }));
    searchDetail = `BM25 top ${config.topK}`;
  } else {
    const budget = armBudget(config.topK);
    // Sequential rather than concurrent: the arms do not race, and running them
    // in order keeps the trace events in the order the user reads them.
    vectorHits = await runVectorArm(budget);
    keywordHits = runKeywordArm(budget);
    const armNote = searchFailure ? ', vector arm unavailable' : '';
    if (config.fusion === 'weighted') {
      const fused = weightedFusion(vectorHits, keywordHits, config.hybridAlpha);
      fusedIds = fused.map((f) => ({ id: f.id, fusedScore: finiteScore(f.score) }));
      searchDetail = `hybrid, weighted alpha ${config.hybridAlpha.toFixed(2)}${armNote}`;
    } else {
      const fused = reciprocalRankFusion([vectorHits, keywordHits], config.rrfK);
      // RRF's raw values live near 1/(k+1) — around 0.016 at k=60 — which is
      // unreadable next to a similarity. Dividing by the best score preserves
      // the ranking and the ratios while putting the column on a 0..1 scale;
      // RRF_NOTE tells the user that is what the column is.
      const best = finiteScore(fused[0]?.score);
      fusedIds = fused.map((f) => ({ id: f.id, fusedScore: best > 0 ? finiteScore(f.score) / best : 0 }));
      searchDetail = `hybrid, RRF k=${config.rrfK}${armNote}`;
    }
    fusedIds = fusedIds.slice(0, config.topK);
  }

  const vectorById = new Map(vectorHits.map((h) => [h.id, h]));
  const keywordById = new Map(keywordHits.map((h) => [h.id, h]));

  let orphanCount = 0;
  const candidates: Candidate[] = fusedIds.map((entry, i) => {
    const chunk = chunkById.get(entry.id) ?? allChunkById.get(entry.id);
    const hit = vectorById.get(entry.id);
    if (!chunk) orphanCount += 1;
    const text = chunk?.text ?? hit?.text ?? '';
    // A hit with no matching chunk means the index is stale; the store's own
    // flattened copy of the metadata is the only description left of it.
    const metadata: ChunkMetadata = chunk ? chunk.metadata : unflattenMetadata(hit?.metadata ?? {});
    const keywordHit = keywordById.get(entry.id);
    return {
      chunkId: entry.id,
      text,
      metadata,
      vectorScore: optionalScore(hit?.score),
      keywordScore: optionalScore(keywordHit?.score),
      fusedScore: finiteScore(entry.fusedScore),
      matchedTerms: keywordHit?.matchedTerms ?? matchedTermsFor(text),
      injectionFindings: scanForInjection(text).findings,
      included: true,
      preRank: i + 1,
    };
  });

  timings.searchMs = emit(
    'search',
    searchFailure ? `Searched (${config.mode}) — the vector arm failed` : `Searched (${config.mode})`,
    searchStart,
    searchFailure ? 'error' : 'ok',
    {
      mode: config.mode,
      topK: config.topK,
      vectorHits: vectorHits.length,
      keywordHits: keywordHits.length,
      candidates: candidates.length,
      fusion: config.mode === 'hybrid' ? config.fusion : undefined,
      overFetchPerArm: config.mode === 'hybrid' ? armBudget(config.topK) : undefined,
      vectorArmError: searchFailure ?? undefined,
    },
  );

  if (orphanCount > 0) {
    diagnostics.push(
      diagnostic(
        'retrieval.stale_index',
        'warn',
        `${orphanCount} retrieved vector${orphanCount === 1 ? ' is' : 's are'} not part of the current chunk set — the index is out of date with the chunking configuration. Re-index to bring them back into agreement.`,
        'retrieval',
        { orphans: orphanCount },
      ),
    );
  }

  // A run with no namespace or a failed search already carries the precise
  // reason; a second, vaguer diagnostic would only compete with it.
  const searchRan = !searchFailure && (namespace.length > 0 || config.mode === 'keyword');
  if (candidates.length === 0 && candidatePool.length > 0 && query.length > 0 && searchRan) {
    const because =
      config.mode === 'keyword'
        ? 'No query term (after stopword removal and stemming) appears in any chunk.'
        : 'Either the namespace holds no vectors yet — index the chunks first — or no term of the query matched in the keyword arm.';
    diagnostics.push(
      diagnostic(
        'retrieval.no_results',
        'warn',
        `The search returned nothing from ${candidatePool.length} candidate chunk${candidatePool.length === 1 ? '' : 's'}. ${because}`,
        'retrieval',
        { mode: config.mode, pool: candidatePool.length },
      ),
    );
  }

  // --- 4. similarity threshold -------------------------------------------
  // The threshold is documented as a *similarity* floor, so it is applied to
  // the similarity — never to a BM25 score or a fused rank score, which live on
  // scales where "0.15" means nothing. Keyword-only hits in hybrid mode have no
  // similarity to test and are therefore not judged by one.
  const thresholdApplies = config.similarityThreshold > 0 && config.mode !== 'keyword';
  const bestScoreSeen = maxOf(
    candidates.filter((c) => c.vectorScore !== undefined).map((c) => c.vectorScore as number),
  );
  let removedByThreshold = 0;

  if (thresholdApplies) {
    for (const c of candidates) {
      if (c.vectorScore === undefined) continue;
      if (c.vectorScore < config.similarityThreshold) {
        c.included = false;
        c.exclusionReason = `similarity ${c.vectorScore.toFixed(3)} is below the ${config.similarityThreshold.toFixed(2)} threshold`;
        removedByThreshold += 1;
      }
    }
  }

  const afterThreshold = candidates.filter((c) => c.included);
  if (thresholdApplies && candidates.length > 0 && afterThreshold.length === 0 && removedByThreshold > 0) {
    const best = bestScoreSeen ?? 0;
    diagnostics.push(
      diagnostic(
        'retrieval.threshold_removed_all',
        'warn',
        `The similarity threshold of ${config.similarityThreshold.toFixed(2)} removed all ${candidates.length} retrieved chunk${candidates.length === 1 ? '' : 's'}. The best similarity the search found was ${best.toFixed(3)}, so nothing could have passed — lower the threshold below ${best.toFixed(3)} to admit the top result.`,
        'retrieval',
        {
          threshold: config.similarityThreshold,
          bestScore: Number(best.toFixed(4)),
          removed: removedByThreshold,
          shortfall: Number((config.similarityThreshold - best).toFixed(4)),
        },
      ),
    );
  }

  // Pre-rerank ordering: survivors first, then the chunks the threshold cut.
  // `rankBeforeRerank` is measured against this, so the movement the inspector
  // draws is movement within one consistent numbering.
  [...afterThreshold, ...candidates.filter((c) => !c.included)].forEach((c, i) => {
    c.preRank = i + 1;
  });

  // --- 5. rerank ----------------------------------------------------------
  const rerankStart = now();
  const reranker = args.deps?.reranker;
  let survivingOrder: Candidate[] = afterThreshold;
  let rerankRan = false;
  let rerankFailure: string | null = null;

  if (config.rerankEnabled && !reranker) {
    diagnostics.push(
      diagnostic(
        'retrieval.reranker_unavailable',
        'info',
        'Reranking is switched on but no reranker was supplied, so the retrieval order was kept unchanged.',
        'retrieval',
      ),
    );
  }

  if (config.rerankEnabled && reranker && afterThreshold.length > 0) {
    const topN = Math.max(1, Math.min(config.rerankTopN, afterThreshold.length));
    const candidateInput: RerankCandidate[] = afterThreshold.map((c) => ({
      id: c.chunkId,
      text: c.text,
      score: c.fusedScore,
      metadata: flattenMetadata(c.metadata),
    }));
    try {
      const results = await reranker.rerank({ query: rawQuery, candidates: candidateInput, topN });
      const byId = new Map(afterThreshold.map((c) => [c.chunkId, c]));
      const seen = new Set<string>();
      const usable: RerankResult[] = [];
      for (const r of results ?? []) {
        if (!r || !byId.has(r.id) || seen.has(r.id)) continue;
        seen.add(r.id);
        usable.push(r);
      }
      const rankOrder = (r: RerankResult): number =>
        Number.isFinite(r.newRank) ? r.newRank : Number.POSITIVE_INFINITY;
      const ordered = usable
        .sort(
          (a, b) =>
            rankOrder(a) - rankOrder(b) || (b.rerankScore ?? 0) - (a.rerankScore ?? 0) || a.id.localeCompare(b.id),
        )
        .slice(0, topN);

      const kept: Candidate[] = [];
      let moved = 0;
      ordered.forEach((r, i) => {
        const c = byId.get(r.id);
        if (!c) return;
        // A non-finite rerank score is left absent rather than backfilled from
        // the fused score: `finalScore` already falls back to the fused score,
        // and printing one in the rerank column would attribute a number to the
        // reranker that it never produced.
        c.rerankScore = optionalScore(r.rerankScore);
        // The reranker's own `previousRank` is not trusted for this: the field
        // the UI subtracts from must come from the same numbering as `rank`.
        c.rankBeforeRerank = c.preRank;
        c.rerankRationale =
          (r.rationale ?? '').trim() ||
          `${reranker.descriptor.id} placed this at position ${i + 1} and gave no rationale.`;
        if (c.preRank !== i + 1) moved += 1;
        kept.push(c);
      });

      const keptIds = new Set(kept.map((c) => c.chunkId));
      for (const c of afterThreshold) {
        // Every candidate the reranker saw carries its pre-rerank position, so
        // the inspector can show the movement of the ones it dropped too.
        c.rankBeforeRerank = c.preRank;
        if (keptIds.has(c.chunkId)) continue;
        c.included = false;
        c.exclusionReason =
          kept.length < topN
            ? `the reranker returned ${kept.length} usable result${kept.length === 1 ? '' : 's'} of the ${afterThreshold.length} it was given, and this chunk was not among them`
            : `not in the reranker's top ${topN} of ${afterThreshold.length}`;
      }

      survivingOrder = kept;
      rerankRan = true;
      timings.rerankMs = emit('rerank', `Reranked with ${reranker.descriptor.id}`, rerankStart, 'ok', {
        reranker: reranker.descriptor.id,
        candidates: afterThreshold.length,
        kept: kept.length,
        topN,
        moved,
      });
    } catch (e) {
      // A reranker is an optimization, not a dependency: losing it degrades the
      // ordering, it does not invalidate the retrieval.
      rerankFailure = errorMessage(e);
      timings.rerankMs = emit('rerank', 'Reranking failed', rerankStart, 'error', {
        reranker: reranker.descriptor.id,
        error: rerankFailure,
      });
      diagnostics.push(
        diagnostic(
          'retrieval.rerank_failed',
          'warn',
          `Reranking failed (${reranker.descriptor.id}): ${rerankFailure}. The unreranked retrieval order was kept.`,
          'retrieval',
          { reranker: reranker.descriptor.id },
        ),
      );
    }
  } else {
    const why = !config.rerankEnabled
      ? 'Reranking disabled'
      : !reranker
        ? 'Reranking unavailable — no reranker was supplied'
        : 'Reranking skipped — nothing survived to rerank';
    emit('rerank', why, rerankStart, 'skipped', {
      enabled: config.rerankEnabled,
      available: Boolean(reranker),
      candidates: afterThreshold.length,
    });
  }

  // --- 6. near-duplicate collapse ----------------------------------------
  // Overlapping chunks make near-duplicates genuinely common, and two copies of
  // the same passage buy the model nothing while costing it context budget.
  // They stay in `results` — only their place in the context is taken away.
  let dedupedCount = 0;
  if (config.dedupeNearDuplicates) {
    const keptGrams: { chunkId: string; grams: Set<string>; normalized: string }[] = [];
    for (const c of survivingOrder) {
      if (!c.included) continue;
      const grams = trigrams(c.text);
      const normalized = collapseWhitespace(c.text).toLowerCase();
      let duplicateOf: { chunkId: string; similarity: number } | null = null;
      for (const kept of keptGrams) {
        // Text shorter than three characters (or missing entirely, as for a
        // stale-index hit) has no trigrams, and Jaccard over two empty sets is
        // 1 — which would declare "A" and "B" the same passage. Those cases
        // fall back to exact comparison of the normalized text.
        const similarity =
          kept.grams.size === 0 || grams.size === 0
            ? kept.normalized.length > 0 && kept.normalized === normalized
              ? 1
              : 0
            : jaccard(kept.grams, grams);
        if (similarity > NEAR_DUPLICATE_JACCARD) {
          duplicateOf = { chunkId: kept.chunkId, similarity };
          break;
        }
      }
      if (duplicateOf) {
        c.included = false;
        c.duplicateOf = duplicateOf;
        dedupedCount += 1;
      } else {
        keptGrams.push({ chunkId: c.chunkId, grams, normalized });
      }
    }
  }

  // --- 7. context assembly ------------------------------------------------
  const contextStart = now();
  const groupA = survivingOrder.filter((c) => c.included);
  // Ranks are assigned here and not revised afterwards, so a chunk's rank in
  // `results` is the same number as its rank inside the assembled context.
  const contextInput = groupA.map((c, i) => toRetrieved(c, i + 1));

  let context: AssembledContext | null = null;
  let budgetDropped = 0;
  try {
    const assembled: AssembledContext = assembleContext({
      question: rawQuery,
      retrieved: contextInput,
      template: args.contextTemplate,
      maxChunks: config.maxContextChunks,
      maxTokens: config.maxContextTokens,
    });
    context = assembled;

    // Inclusion is read back off the assembled context rather than assumed, so
    // `includedInContext` can never claim a chunk the model will not actually
    // see, whatever the assembler decided to drop.
    const inContext = new Set(assembled.blocks.map((b) => b.chunkId));
    const droppedForBudget = new Set(assembled.droppedChunkIds ?? []);
    for (const c of groupA) {
      if (inContext.has(c.chunkId)) continue;
      c.included = false;
      budgetDropped += 1;
      c.exclusionReason = droppedForBudget.has(c.chunkId)
        ? `dropped to fit the context budget (max ${config.maxContextChunks} chunks / ~${config.maxContextTokens} tokens)`
        : `not placed in the assembled context (budget: max ${config.maxContextChunks} chunks / ~${config.maxContextTokens} tokens)`;
    }

    timings.contextMs = emit('context', 'Assembled the LLM context', contextStart, 'ok', {
      blocks: assembled.blocks.length,
      estimatedTokens: assembled.estimatedTokens,
      truncated: assembled.truncated,
      droppedForBudget: budgetDropped,
      nearDuplicatesExcluded: dedupedCount,
    });
  } catch (e) {
    // Retrieval already produced everything the inspector needs; a failed
    // assembly must not destroy that evidence, so the run is returned with a
    // null context and an explicit error rather than thrown away.
    timings.contextMs = emit('context', 'Context assembly failed', contextStart, 'error', { error: errorMessage(e) });
    for (const c of groupA) {
      c.included = false;
      c.exclusionReason = 'context assembly failed before this chunk could be placed';
    }
    diagnostics.push(
      diagnostic(
        'retrieval.context_failed',
        'error',
        `Context assembly failed: ${errorMessage(e)}. The retrieved chunks are still listed, but no prompt was built.`,
        'context',
      ),
    );
  }

  // --- final ordering, ranks and results ----------------------------------
  const inA = new Set(groupA.map((c) => c.chunkId));
  const groupB = candidates.filter((c) => !inA.has(c.chunkId)).sort((a, b) => a.preRank - b.preRank);
  const finalOrder = [...groupA, ...groupB];

  const rankByChunkId = new Map<string, number>();
  finalOrder.forEach((c, i) => rankByChunkId.set(c.chunkId, i + 1));
  for (const c of finalOrder) {
    if (!c.duplicateOf) continue;
    const of = rankByChunkId.get(c.duplicateOf.chunkId);
    c.exclusionReason = `near-duplicate of ${of === undefined ? 'a higher-ranked chunk' : `#${of}`} (${Math.round(c.duplicateOf.similarity * 100)}% trigram overlap)`;
  }
  const results = finalOrder.map((c, i) => toRetrieved(c, i + 1));

  const flagged = results.filter((r) => r.injectionFindings.some((f) => f.severity !== 'info'));
  if (flagged.length > 0) {
    const inContextCount = flagged.filter((r) => r.includedInContext).length;
    const sample = flagged[0].injectionFindings.find((f) => f.severity !== 'info');
    diagnostics.push(
      diagnostic(
        'retrieval.injection_in_results',
        'warn',
        `${flagged.length} retrieved chunk${flagged.length === 1 ? '' : 's'} contain${flagged.length === 1 ? 's' : ''} text that reads as an instruction to the model rather than as content${inContextCount > 0 ? `, and ${inContextCount} of them reached the context` : ', though none reached the context'}. Detection is pattern-based, so a document that merely discusses prompt injection will be flagged too; RAGLab warns rather than silently removing anything.`,
        'retrieval',
        {
          chunkIds: flagged.map((r) => r.chunkId),
          inContext: inContextCount,
          rules: Array.from(new Set(flagged.flatMap((r) => r.injectionFindings.map((f) => f.ruleId)))),
          example: sample ? excerpt(sample.excerpt, 100) : undefined,
        },
      ),
    );
  }

  // --- funnel -------------------------------------------------------------
  // Inactive stages explain *why* they did not run. "Disabled" is the wrong
  // story for a threshold the user did set but that cannot apply to BM25
  // scores, or for a reranker that was configured and then failed.
  const filterDetail = filterActive
    ? filterDescription
    : config.metadataFilterEnabled
      ? 'filtering is on, but no clause is switched on'
      : '';

  const thresholdDetail = thresholdApplies
    ? config.mode === 'hybrid'
      ? `similarity >= ${config.similarityThreshold.toFixed(2)} (vector arm only)`
      : `similarity >= ${config.similarityThreshold.toFixed(2)}`
    : config.mode === 'keyword'
      ? 'not applicable — BM25 scores are not similarities'
      : `threshold is ${config.similarityThreshold.toFixed(2)} — nothing is dropped for its score`;

  const rerankDetail = rerankRan
    ? `top ${survivingOrder.length} of ${afterThreshold.length} by ${reranker?.descriptor.id ?? 'reranker'}`
    : rerankFailure
      ? `${reranker?.descriptor.id ?? 'the reranker'} failed — the retrieval order was kept`
      : config.rerankEnabled && !reranker
        ? 'enabled, but no reranker was supplied'
        : config.rerankEnabled
          ? 'nothing survived to rerank'
          : '';

  const contextParts = [`max ${config.maxContextChunks} chunks / ~${config.maxContextTokens} tokens`];
  if (dedupedCount > 0) contextParts.push(`${dedupedCount} near-duplicate${dedupedCount === 1 ? '' : 's'} excluded`);
  if (budgetDropped > 0) contextParts.push(`${budgetDropped} over budget`);

  const stages: FunnelStageInput[] = [
    { id: 'total', count: chunks.length, applied: true, detail: `${chunks.length} chunk${chunks.length === 1 ? '' : 's'} in the experiment` },
    { id: 'metadataFilter', count: candidatePool.length, applied: filterActive, detail: filterDetail },
    { id: 'vectorSearch', count: candidates.length, applied: true, label: searchLabel(config.mode), detail: searchDetail },
    { id: 'threshold', count: afterThreshold.length, applied: thresholdApplies, detail: thresholdDetail },
    { id: 'rerank', count: survivingOrder.length, applied: rerankRan, detail: rerankDetail },
    {
      id: 'context',
      count: context?.blocks.length ?? 0,
      applied: true,
      detail: context ? contextParts.join(', ') : 'context assembly failed — no prompt was built',
    },
  ];

  timings.totalMs = round(now() - started);

  return {
    id: runId('ret'),
    query: rawQuery,
    config,
    embeddingProviderId: embeddingId,
    vectorStoreId: storeId,
    rerankerId: reranker?.descriptor.id,
    queryVectorPreview: queryVector ? queryVector.slice(0, QUERY_VECTOR_PREVIEW_DIMS) : null,
    queryVectorDimensions: queryVector ? queryVector.length : null,
    results,
    funnel: buildFunnel(stages),
    context,
    timings,
    diagnostics,
    ranAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// runAnswer
// ---------------------------------------------------------------------------

function mergeDiagnostics(base: Diagnostic[], extra: Diagnostic[]): Diagnostic[] {
  const out = [...base];
  const seen = new Set(base.map((d) => d.id));
  for (const d of extra) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    out.push(d);
  }
  return out;
}

export function runAnswer(args: AnswerArgs): Promise<AnswerRun>;
export function runAnswer(args: AnswerArgsWithDepsLLM): Promise<AnswerRun>;
export async function runAnswer(args: AnswerArgsWithDepsLLM): Promise<AnswerRun> {
  const started = now();
  const emit = makeEmitter(started, args.onEvent);
  const retrieval = await runRetrieval(args);
  const llm = args.llm ?? args.deps?.llm;

  const notes: string[] = [...scoreScaleNotes(retrieval.config)];

  // Retrieval's diagnostics travel with the answer so the trace sees them even
  // when the caller only ever looks at the AnswerRun.
  const build = (fields: {
    answer: string;
    abstained: boolean;
    llmMs: number;
    providerId: string;
    citations?: AnswerRun['citations'];
    isDeterministic?: boolean;
    extraNotes?: string[];
    extraDiagnostics?: Diagnostic[];
  }): AnswerRun => ({
    id: runId('ans'),
    retrieval,
    answer: fields.answer,
    citations: fields.citations ?? [],
    llmProviderId: fields.providerId,
    isDeterministic: fields.isDeterministic ?? true,
    abstained: fields.abstained,
    notes: [...notes, ...(fields.extraNotes ?? [])],
    llmMs: fields.llmMs,
    totalMs: round(now() - started),
    diagnostics: mergeDiagnostics(retrieval.diagnostics, fields.extraDiagnostics ?? []),
    ranAt: new Date().toISOString(),
  });

  if (!llm) {
    // The trace shows the step that did not run for the same reason the funnel
    // shows a disabled stage: a missing row has to be interpreted, an explicit
    // "skipped" does not.
    emit('llm', 'Skipped — no language model provider was supplied', now(), 'skipped');
    return build({
      answer:
        'No language model provider was supplied to this run, so no answer was generated. The retrieval results are still complete and inspectable.',
      abstained: true,
      llmMs: 0,
      providerId: 'none',
      extraDiagnostics: [
        diagnostic(
          'answer.no_llm_provider',
          'error',
          'runAnswer was called without a language model provider, so only retrieval ran.',
          'llm',
        ),
      ],
    });
  }

  const context = retrieval.context;
  if (!context || context.blocks.length === 0) {
    // Calling the model with an empty context invites it to answer from its
    // parameters, which is exactly the failure RAG exists to prevent. RAGLab
    // abstains instead, and says which stage emptied the context.
    const funnelStory = retrieval.funnel.stages
      .filter((s) => s.applied && s.removed > 0)
      .map((s) => `${s.label.toLowerCase()} removed ${s.removed}`)
      .join('; ');
    emit('llm', `Skipped — ${llm.descriptor.id} was not called on an empty context`, now(), 'skipped', {
      provider: llm.descriptor.id,
      contextBlocks: 0,
    });
    return build({
      answer:
        'No chunks survived retrieval, so there is nothing to answer from. Rather than let the model answer from memory, this run abstains.' +
        (funnelStory ? ` The funnel shows where the candidates went: ${funnelStory}.` : ''),
      abstained: true,
      llmMs: 0,
      providerId: llm.descriptor.id,
      extraNotes: ['The model was not called: the assembled context was empty.'],
      extraDiagnostics: [
        diagnostic(
          'answer.empty_context',
          'warn',
          'The assembled context was empty, so the language model was never called and the run abstained. Check the funnel: a metadata filter or the similarity threshold is the usual cause.',
          'llm',
          { funnel: retrieval.funnel.stages.map((s) => ({ id: s.id, count: s.count, removed: s.removed })) },
        ),
      ],
    });
  }

  const llmStart = now();
  try {
    const out = await llm.generate({
      system: context.system,
      prompt: context.renderedPrompt,
      context: context.blocks,
      question: retrieval.query,
      signal: args.signal,
    });
    const llmMs = emit('llm', `Generated an answer with ${llm.descriptor.id}`, llmStart, 'ok', {
      provider: out.providerId || llm.descriptor.id,
      contextBlocks: context.blocks.length,
      citations: out.citations?.length ?? 0,
      abstained: out.abstained,
      finishReason: out.finishReason,
      inputTokens: out.usage?.inputTokens,
      outputTokens: out.usage?.outputTokens,
    });
    return build({
      answer: out.text,
      abstained: Boolean(out.abstained),
      llmMs,
      providerId: out.providerId || llm.descriptor.id,
      citations: out.citations ?? [],
      isDeterministic: Boolean(out.isDeterministic),
      extraNotes: out.notes ?? [],
    });
  } catch (e) {
    const message = errorMessage(e);
    const llmMs = emit('llm', 'Answer generation failed', llmStart, 'error', {
      provider: llm.descriptor.id,
      error: message,
    });
    return build({
      answer: `Answer generation failed (${llm.descriptor.id}): ${message}. Retrieval itself succeeded — the chunks and the exact prompt are still inspectable.`,
      abstained: true,
      llmMs,
      providerId: llm.descriptor.id,
      // A transport or provider failure is not reproducible: the same inputs
      // may well answer on the next attempt, so this run must not claim to be
      // deterministic.
      isDeterministic: false,
      extraNotes: [`The provider call failed, so this run is not reproducible: ${message}`],
      extraDiagnostics: [
        diagnostic(
          'answer.llm_failed',
          'error',
          `Answer generation failed (${llm.descriptor.id}): ${message}. Retrieval is unaffected.`,
          'llm',
          { provider: llm.descriptor.id, rawError: message },
        ),
      ],
    });
  }
}

export { Bm25Index } from './keyword';
export type { Bm25Hit, Bm25Options } from './keyword';
export { buildFunnel, FUNNEL_STAGE_ORDER } from './funnel';
export type { FunnelStageInput } from './funnel';
export {
  reciprocalRankFusion,
  weightedFusion,
  DEFAULT_RRF_K,
  WEIGHTED_FUSION_NOTE,
  RRF_NOTE,
  BM25_SCORE_NOTE,
} from './fusion';
export type { ScoredId, RrfEntry, WeightedEntry } from './fusion';
