import { contentTerms, stem } from '@/core/util/text';

/**
 * Okapi BM25 over the chunk set.
 *
 * This is RAGLab's keyword leg: it exists so a user can see, side by side, what
 * lexical matching finds that dense retrieval misses (exact identifiers, rare
 * nouns, version strings) and vice versa. It is built in memory from the same
 * `Chunk[]` the vector index was built from, so the two legs always describe
 * the same corpus.
 */

export interface Bm25Hit {
  id: string;
  /**
   * Raw, unbounded BM25 score. Deliberately not normalized here: a score only
   * means something relative to the other documents in *this* result set, and
   * squashing it into [0,1] inside the index would hide that from the fusion
   * step — which is the only place that knows which scores are being combined,
   * and how. Normalization belongs there, not here.
   */
  score: number;
  /** The original (pre-stem) query terms that matched, for UI highlighting. */
  matchedTerms: string[];
}

export interface Bm25Options {
  /** Term-frequency saturation. Higher = repeated terms keep adding score. */
  k1?: number;
  /** Length normalization. 0 = ignore document length, 1 = fully normalize. */
  b?: number;
}

const DEFAULT_K1 = 1.2;
const DEFAULT_B = 0.75;

/**
 * Floor for the idf. With the +1 variant below the idf is already positive, but
 * a term present in every document lands within rounding distance of zero — and
 * a single-term query over such a term would then score every document exactly
 * 0 and return nothing at all. The floor keeps those documents retrievable
 * while contributing essentially no discriminating power, which is the honest
 * outcome: the term really does not distinguish anything.
 */
const IDF_FLOOR = 1e-6;

interface Posting {
  doc: number;
  tf: number;
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export class Bm25Index {
  private readonly ids: string[] = [];
  private readonly docLengths: number[] = [];
  private readonly postings = new Map<string, Posting[]>();
  private readonly idf = new Map<string, number>();
  private readonly avgdl: number;
  private readonly k1: number;
  private readonly b: number;

  constructor(docs: { id: string; text: string }[], opts?: Bm25Options) {
    this.k1 = positiveOr(opts?.k1, DEFAULT_K1);
    // b is a proportion; anything outside [0,1] is a caller error, not a knob.
    const b = positiveOr(opts?.b, DEFAULT_B);
    this.b = b > 1 ? DEFAULT_B : b;

    const seen = new Set<string>();
    for (const doc of docs ?? []) {
      if (!doc || typeof doc.id !== 'string' || doc.id.length === 0) continue;
      // Postings are keyed by position and reported by id, so a repeated id
      // would emit the same id twice in one result list — and fusion, which
      // merges the two arms by id, would count that document twice. First
      // occurrence wins, deterministically.
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      const index = this.ids.length;
      this.ids.push(doc.id);

      // Same tokenizer the demo embedder and the metrics use, so "matched
      // terms" means the same thing everywhere in the app.
      const terms = contentTerms(doc.text ?? '').map(stem);
      this.docLengths.push(terms.length);

      const counts = new Map<string, number>();
      for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
      for (const [term, tf] of counts) {
        const list = this.postings.get(term);
        if (list) list.push({ doc: index, tf });
        else this.postings.set(term, [{ doc: index, tf }]);
      }
    }

    const totalLength = this.docLengths.reduce((a, x) => a + x, 0);
    // An empty corpus, or one with no content words, must not divide by zero;
    // 1 makes the length-normalization factor a no-op in that case.
    this.avgdl = this.ids.length > 0 && totalLength > 0 ? totalLength / this.ids.length : 1;

    const n = this.ids.length;
    for (const [term, list] of this.postings) {
      const df = list.length;
      // Lucene's BM25 idf: ln(1 + (N - df + 0.5) / (df + 0.5)). The textbook
      // form without the +1 turns negative once a term appears in more than
      // half the corpus, which on a 20-chunk experiment about leave policy
      // would *penalize* documents for containing the word "leave".
      this.idf.set(term, Math.max(IDF_FLOOR, Math.log(1 + (n - df + 0.5) / (df + 0.5))));
    }
  }

  get size(): number {
    return this.ids.length;
  }

  search(query: string, topK: number): Bm25Hit[] {
    const k = Number.isFinite(topK) && topK > 0 ? Math.floor(topK) : 0;
    if (k === 0 || this.ids.length === 0) return [];

    // Keep the original surface forms alongside their stems: the score is
    // computed on stems, but the UI highlights what the user actually typed.
    const originals = contentTerms(query ?? '');
    const byStem = new Map<string, string[]>();
    for (const original of originals) {
      const stemmed = stem(original);
      const list = byStem.get(stemmed);
      if (!list) byStem.set(stemmed, [original]);
      else if (!list.includes(original)) list.push(original);
    }
    if (byStem.size === 0) return [];

    const scores = new Map<number, number>();
    const matched = new Map<number, string[]>();

    // A term repeated in the query is scored once: query-side term frequency
    // adds noise on queries this short and is not part of the standard Okapi
    // ranking function.
    for (const [stemmed, surfaces] of byStem) {
      const postings = this.postings.get(stemmed);
      if (!postings) continue;
      const idf = this.idf.get(stemmed) ?? IDF_FLOOR;

      for (const posting of postings) {
        const dl = this.docLengths[posting.doc];
        const denominator = posting.tf + this.k1 * (1 - this.b + (this.b * dl) / this.avgdl);
        if (denominator <= 0) continue;
        const contribution = idf * ((posting.tf * (this.k1 + 1)) / denominator);
        scores.set(posting.doc, (scores.get(posting.doc) ?? 0) + contribution);

        const terms = matched.get(posting.doc);
        if (!terms) matched.set(posting.doc, [...surfaces]);
        else for (const surface of surfaces) if (!terms.includes(surface)) terms.push(surface);
      }
    }

    const hits: Bm25Hit[] = [];
    for (const [doc, score] of scores) {
      // A document that matched nothing is absent; a score of exactly 0 would
      // mean "matched, but told us nothing", which is not worth returning.
      if (score <= 0) continue;
      hits.push({ id: this.ids[doc], score, matchedTerms: matched.get(doc) ?? [] });
    }

    // Ties broken by id so the same query always produces the same ordering.
    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return hits.slice(0, k);
  }

  /**
   * True when a term appears anywhere in the corpus. The argument goes through
   * the same tokenizer the index was built with, so a surface form the index
   * could never contain (punctuation, a stopword, a single character) answers
   * `false` instead of missing a term that is genuinely indexed.
   */
  has(term: string): boolean {
    const [first] = contentTerms(typeof term === 'string' ? term : '');
    return first !== undefined && this.postings.has(stem(first));
  }
}
