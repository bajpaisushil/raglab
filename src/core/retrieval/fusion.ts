import { clamp, minMaxNormalize } from '@/core/util/stats';

/**
 * Rank fusion for hybrid retrieval.
 *
 * Two legs, two incompatible number lines: the vector leg produces a rescaled
 * cosine in [0,1] where 0.62 is a respectable match, and the BM25 leg produces
 * an unbounded sum of idf terms where 0.62 is nearly nothing and 14 is common.
 * Combining them requires either ignoring the scores entirely (RRF) or forcing
 * them onto a shared scale first (weighted). RAGLab implements both because
 * the choice is exactly the kind of thing the lab exists to let you feel.
 */

export interface ScoredId {
  id: string;
  score: number;
}

/**
 * The conventional RRF constant. It damps the difference between the top ranks:
 * with k = 60, rank 1 scores 1/61 and rank 2 scores 1/62, so a document has to
 * appear in *both* lists to beat a document that tops only one.
 */
export const DEFAULT_RRF_K = 60;

/** Ties broken by id so the same two input lists always fuse to the same order. */
const byScoreThenId = (a: ScoredId, b: ScoredId): number => b.score - a.score || a.id.localeCompare(b.id);

const isUsable = (entry: { id: string; score: number } | undefined | null): entry is ScoredId =>
  Boolean(entry) && typeof entry?.id === 'string' && entry.id.length > 0 && Number.isFinite(entry.score);

export interface RrfEntry {
  id: string;
  /** Raw RRF score: the sum over lists of 1/(k + rank). Bounded by lists/(k+1). */
  score: number;
  /** 1-based rank in each input list, `null` where the id did not appear. */
  ranks: (number | null)[];
}

/**
 * Reciprocal rank fusion: score = Σ 1/(k + rank), ranks 1-based.
 *
 * Uses only the *positions*, never the scores, which is the entire point — no
 * normalization step can misrepresent one leg's scale because no leg's scale is
 * consulted. A document present in only one list simply receives one term.
 */
export function reciprocalRankFusion(
  lists: ReadonlyArray<ReadonlyArray<{ id: string }>>,
  k: number = DEFAULT_RRF_K,
): RrfEntry[] {
  // k must stay positive: k + rank appears in a denominator, and a negative k
  // can make it zero (infinite score) or negative (inverted ranking).
  const safeK = Number.isFinite(k) && k > 0 ? k : DEFAULT_RRF_K;
  const source = Array.isArray(lists) ? lists : [];
  const listCount = source.length;
  const byId = new Map<string, RrfEntry>();

  source.forEach((list, listIndex) => {
    const seen = new Set<string>();
    let rank = 0;
    for (const item of list ?? []) {
      const id = item?.id;
      if (typeof id !== 'string' || id.length === 0) continue;
      // A list that repeats an id is scored on its best (first) position only,
      // and the repeat does not consume a rank either: summing both occurrences
      // would double that document's weight, and letting the repeat advance the
      // counter would push every document below it one position down the list
      // for no reason the user could see.
      if (seen.has(id)) continue;
      seen.add(id);
      rank += 1;

      let entry = byId.get(id);
      if (!entry) {
        entry = { id, score: 0, ranks: Array.from({ length: listCount }, () => null as number | null) };
        byId.set(id, entry);
      }
      entry.ranks[listIndex] = rank;
      entry.score += 1 / (safeK + rank);
    }
  });

  return Array.from(byId.values()).sort(byScoreThenId);
}

export interface WeightedEntry {
  id: string;
  /** alpha * normalized vector score + (1 - alpha) * normalized keyword score, in [0,1]. */
  score: number;
  /** Min-max normalized vector score, or null when the vector leg did not return this id. */
  normalizedVector: number | null;
  /** Min-max normalized keyword score, or null when the keyword leg did not return this id. */
  normalizedKeyword: number | null;
}

/**
 * Collapses a leg to one score per id, keeping the best.
 *
 * Deduplicating *before* normalizing matters: a list that returned the same id
 * twice would otherwise contribute that id's score twice to the min and max,
 * moving every other document on the scale.
 */
function bestScoreById(entries: ReadonlyArray<ScoredId> | undefined | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const entry of entries ?? []) {
    if (!isUsable(entry)) continue;
    const current = out.get(entry.id);
    if (current === undefined || entry.score > current) out.set(entry.id, entry.score);
  }
  return out;
}

/** Min-max normalizes a map's values in place, preserving its insertion order. */
function normalizeInPlace(scores: Map<string, number>): void {
  if (scores.size === 0) return;
  const ids = Array.from(scores.keys());
  const normalized = minMaxNormalize(ids.map((id) => scores.get(id) as number));
  ids.forEach((id, i) => scores.set(id, normalized[i]));
}

/**
 * Weighted fusion: min-max normalize each list independently, then blend.
 *
 * Normalizing first is not optional. A raw BM25 score of 11.4 and a cosine
 * similarity of 0.71 describe the same quality of match on two scales that have
 * no common unit; adding them directly would let the keyword leg outvote the
 * vector leg by two orders of magnitude regardless of alpha. Each list is
 * normalized *separately* because the shape of one leg's score distribution
 * must not leak into the other's.
 *
 * The consequence, which RAGLab surfaces rather than hides: normalization is
 * relative to the results of this one query, so a fused score of 0.8 means
 * "near the best of what this query found" and nothing more. Fused scores are
 * NOT comparable across queries, and a 0.8 here is not a 0.8 there.
 */
export function weightedFusion(
  vectorScores: ReadonlyArray<ScoredId>,
  keywordScores: ReadonlyArray<ScoredId>,
  alpha: number,
): WeightedEntry[] {
  // A non-finite alpha would produce NaN scores for every document; an alpha
  // outside [0,1] would produce negative weights. Both are caller errors, and
  // clamping degrades the ranking far less than propagating NaN.
  const a = Number.isFinite(alpha) ? clamp(alpha, 0, 1) : 0.5;

  const vectorById = bestScoreById(vectorScores);
  const keywordById = bestScoreById(keywordScores);
  normalizeInPlace(vectorById);
  normalizeInPlace(keywordById);

  const ids = new Set<string>([...vectorById.keys(), ...keywordById.keys()]);
  const out: WeightedEntry[] = [];
  for (const id of ids) {
    const v = vectorById.get(id);
    const kw = keywordById.get(id);
    // A document only one leg returned contributes 0 from the missing leg. That
    // is a real penalty, and the honest one: the other leg did not rank it, so
    // there is no evidence to credit it with.
    out.push({
      id,
      score: a * (v ?? 0) + (1 - a) * (kw ?? 0),
      normalizedVector: v ?? null,
      normalizedKeyword: kw ?? null,
    });
  }
  return out.sort(byScoreThenId);
}

/**
 * Shown on any run that used weighted fusion. The caveat belongs in the UI, not
 * only in this file's comments: a user comparing two experiments by fused score
 * would otherwise draw a conclusion the numbers cannot support.
 */
export const WEIGHTED_FUSION_NOTE =
  'Weighted fusion min-max normalizes the vector and keyword scores separately before blending them, because BM25 scores and cosine similarities have no common scale. Fused scores are therefore comparable only within this one query — never between queries or between experiments.';

/** The same caveat, applied to reciprocal rank fusion's position-based scores. */
export const RRF_NOTE =
  'Reciprocal rank fusion scores positions rather than scores, so its output is a ranking signal rather than a similarity: a raw RRF score peaks near 1/(k+1). The score column shows each result as a fraction of this query\'s best RRF score, so 1.00 means "top of this result set" and nothing more — the numbers are meaningful only within this one query.';

/**
 * The same caveat for keyword-only runs, where the displayed score is a BM25
 * score divided by the best BM25 score of the same query.
 */
export const BM25_SCORE_NOTE =
  'BM25 scores are unbounded and depend on the corpus, so the score column shows each hit as a fraction of this query\'s best hit (1.00 = best match found). That ratio is comparable within this query only, not between queries or experiments.';
