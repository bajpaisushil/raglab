import type { EmbeddingProvider, ProviderDescriptor } from '@/core/types';
import { contentTerms, stem } from '@/core/util/text';
import { l2Normalize } from '@/core/util/vector';

export const DEMO_EMBEDDING_ID = 'demo-lexical';
export const DEMO_EMBEDDING_DIMENSIONS = 384;

const DEMO_EMBEDDING_NOTES =
  "Deterministic hashed lexical embedding (384 dims, signed hashing). Captures word overlap and morphology, NOT semantics — 'car' and 'automobile' will not match. Words are matched on ASCII letters/digits; other scripts fall back to character n-grams, which is weaker. Hashing into 384 dimensions leaves a collision floor that grows with chunk length — measured mean similarity between unrelated texts is ~0.04 for a short sentence, ~0.13 at 25 words and ~0.20 at 150 — so a low score here is noise, not weak evidence. Zero cost, runs locally, no data leaves this device.";

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
/**
 * Independent basis for the sign hash. The value is the golden-ratio constant
 * used as a conventional arbitrary seed; all that matters is that it differs
 * from the index basis so index and sign are uncorrelated.
 */
const SIGN_BASIS = 0x9e3779b9;

/** FNV-1a over UTF-16 code units, byte-at-a-time so non-ASCII still mixes. */
function fnv1a(input: string, basis: number = FNV_OFFSET_BASIS): number {
  let h = basis >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h = Math.imul(h ^ (code & 0xff), FNV_PRIME) >>> 0;
    if (code > 0xff) h = Math.imul(h ^ (code >>> 8), FNV_PRIME) >>> 0;
  }
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// Feature weighting
// ---------------------------------------------------------------------------

/** Phrase matches are a bonus on top of word overlap, never a replacement. */
const BIGRAM_WEIGHT = 0.6;
/**
 * Character grams are a fuzzy safety net for what the stemmer misses
 * ("entitlement"/"entitle", "reimbursement"/"reimburse", a typo). Tuned by
 * measurement: at 0.7 those pairs score 0.20-0.27 — without them they score
 * exactly 0 — while words that merely share a common suffix
 * ("reimbursement"/"establishment") stay below 0.06.
 *
 * The cost is real and is not zero: on unrelated text drawn from disjoint
 * vocabularies, mean |cosine| rises from 0.03 to 0.10 at 10 terms, 0.09 to 0.14
 * at 60, and 0.16 to 0.20 at 150. The extra features crowd 384 dimensions, so
 * the noise floor goes up with them. That trade is worth making — recovering a
 * morphological match is worth more than a few hundredths of separation when
 * related text scores 0.6-0.9 — but the floor it creates is documented in the
 * descriptor notes rather than hidden, because it is what makes a raw
 * similarity threshold below ~0.25 meaningless on long chunks.
 */
const CHAR_GRAM_WEIGHT = 0.7;
const CHAR_GRAM_SIZE = 4;
const CHAR_GRAM_TERMS = 6;
const MIN_CHAR_GRAM_TERM_LENGTH = 5;

/**
 * Stand-in for inverse document frequency.
 *
 * There are no corpus statistics available at embed time — a provider embeds
 * one string at a time and must return the same vector whatever else is in the
 * index — so rarity is *approximated*, not measured. Longer words are, on
 * average, more specific than short ones, and a stable hash bucket adds a small
 * deterministic jitter that breaks ties between same-length words. The jitter
 * carries no information about the language; it only stops whole families of
 * equal-length terms from receiving byte-identical weights.
 */
function inverseFrequencyPrior(term: string): number {
  const lengthPrior = Math.min(2.2, 0.55 + 0.22 * Math.max(0, term.length - 3));
  const bucket = (fnv1a(term) >>> 24) / 255; // 0..1, stable per term
  return lengthPrior * (0.9 + 0.2 * bucket);
}

/** Sublinear term frequency: the tenth "leave" says far less than the first. */
const tfWeight = (count: number): number => 1 + Math.log(count);

function charGrams(term: string, size: number): string[] {
  // Boundary markers make prefixes and suffixes their own features, which is
  // what lets "entitlement"/"entitlements" overlap on nearly every gram.
  const padded = `^${term}$`;
  const out: string[] = [];
  for (let i = 0; i + size <= padded.length; i += 1) out.push(padded.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Scripts the shared tokenizer cannot see
// ---------------------------------------------------------------------------

/**
 * `tokenizeWords()` (frozen, in `core/util/text`) matches `[a-z0-9]` only, so
 * Japanese, Chinese, Greek, Cyrillic, Hebrew, Arabic and even the accented tail
 * of `café` tokenize to nothing or to a truncated stub. Without a fallback an
 * entire CJK document would embed to an all-zero vector: cosine 0 against every
 * query, unretrievable at any threshold, and silently so.
 *
 * So any run of letters/digits that the word path could not fully capture also
 * contributes character n-grams. Only such runs do — a pure-ASCII text produces
 * byte-identical vectors with and without this path, so the word signal is
 * never diluted by it. This matches shared character runs, not meaning, and it
 * is weaker than the word path: a floor, not parity.
 */
const SCRIPT_GRAM_SIZES = [2, 3] as const;
/** Letters/digits outside the `[a-z0-9]` the shared tokenizer can see. */
const UNTOKENIZED_SCRIPT = /[\p{L}\p{N}]/u;
const NON_WORD_RUN = /[^\p{L}\p{N}]+/u;

function hasUntokenizedScript(value: string): boolean {
  return UNTOKENIZED_SCRIPT.test(value.replace(/[a-zA-Z0-9]+/g, ''));
}

/** Code-point aware so a surrogate pair is never split down the middle. */
function scriptGrams(run: string): string[] {
  const chars = Array.from(run);
  if (chars.length <= SCRIPT_GRAM_SIZES[0]) return [run];
  const out: string[] = [];
  for (const size of SCRIPT_GRAM_SIZES) {
    for (let i = 0; i + size <= chars.length; i += 1) out.push(chars.slice(i, i + size).join(''));
  }
  return out;
}

function countAll(items: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return counts;
}

function addFeature(vec: number[], feature: string, weight: number): void {
  if (weight === 0) return;
  const index = fnv1a(feature) % DEMO_EMBEDDING_DIMENSIONS;
  // Signed hashing: unrelated features that collide on a dimension cancel on
  // average instead of piling up, which keeps unrelated texts near zero
  // similarity rather than drifting positive.
  const sign = (fnv1a(feature, SIGN_BASIS) & 1) === 0 ? 1 : -1;
  vec[index] += sign * weight;
}

// ---------------------------------------------------------------------------
// Embedding
// ---------------------------------------------------------------------------

function addScriptFeatures(vec: number[], text: string): void {
  const runs = text
    .toLowerCase()
    .split(NON_WORD_RUN)
    .filter((run) => run.length > 0 && hasUntokenizedScript(run));
  if (runs.length === 0) return;

  for (const [run, runCount] of countAll(runs)) {
    const grams = scriptGrams(run);
    if (grams.length === 0) continue;
    // A flat base weight, not the length prior: a two-character Chinese word is
    // as specific as an eight-letter English one, so scoring runs by length
    // would systematically bury them. There is no corpus to measure with here
    // either way — see inverseFrequencyPrior().
    const base = tfWeight(runCount) / Math.sqrt(grams.length);
    for (const [gram, gramCount] of countAll(grams)) {
      addFeature(vec, `s:${gram}`, base * tfWeight(gramCount));
    }
  }
}

/**
 * Deterministic hashed lexical embedding. The same string always produces the
 * same vector: every step is pure, and the accumulation order is fixed by the
 * insertion order of the feature maps.
 */
export function demoEmbed(text: string): number[] {
  const vec = new Array<number>(DEMO_EMBEDDING_DIMENSIONS).fill(0);
  const stems = contentTerms(text).map(stem);
  if (stems.length === 0) {
    // Empty, punctuation-only or stopword-only input stays an all-zero vector,
    // which scores 0 against everything — the honest answer for text with no
    // content. Text in another script does not: it goes down the gram path.
    addScriptFeatures(vec, text);
    return l2Normalize(vec);
  }

  const unigrams = countAll(stems);
  for (const [term, count] of unigrams) {
    addFeature(vec, `u:${term}`, tfWeight(count) * inverseFrequencyPrior(term));
  }

  const bigrams = countAll(
    stems.slice(0, -1).map((term, i) => `${term} ${stems[i + 1]}`),
  );
  for (const [phrase, count] of bigrams) {
    const [left, right] = phrase.split(' ');
    const prior = (inverseFrequencyPrior(left) + inverseFrequencyPrior(right)) / 2;
    addFeature(vec, `b:${phrase}`, tfWeight(count) * prior * BIGRAM_WEIGHT);
  }

  // Character grams only for the terms this heuristic believes are rarest:
  // they are the ones a near-miss spelling or an unhandled suffix would
  // otherwise lose entirely, and restricting them keeps common words from
  // flooding the vector with sub-word noise.
  const rarest = [...unigrams.keys()]
    .filter((term) => term.length >= MIN_CHAR_GRAM_TERM_LENGTH)
    .sort((a, b) => {
      const delta = inverseFrequencyPrior(b) - inverseFrequencyPrior(a);
      return delta !== 0 ? delta : a.localeCompare(b);
    })
    .slice(0, CHAR_GRAM_TERMS);

  for (const term of rarest) {
    const grams = charGrams(term, CHAR_GRAM_SIZE);
    if (grams.length === 0) continue;
    // Divided by sqrt(count) so a long word does not get more total mass than
    // a short one purely for having more grams.
    const weight =
      (CHAR_GRAM_WEIGHT * tfWeight(unigrams.get(term) ?? 1) * inverseFrequencyPrior(term)) /
      Math.sqrt(grams.length);
    for (const gram of grams) addFeature(vec, `c:${gram}`, weight);
  }

  // Mixed-script text (a Japanese policy with English product names in it) gets
  // both paths; pure-ASCII text is untouched by this call.
  addScriptFeatures(vec, text);

  return l2Normalize(vec);
}

export function describeDemoEmbedding(): ProviderDescriptor {
  return {
    id: DEMO_EMBEDDING_ID,
    label: 'Demo lexical (hashed)',
    kind: 'demo',
    isExternal: false,
    notes: DEMO_EMBEDDING_NOTES,
    available: true,
  };
}

/**
 * RAGLab's zero-cost default embedder. It is honest about being lexical: it
 * will rank a chunk that repeats the query's words above one that paraphrases
 * them, which is exactly the failure mode the Retrieval Inspector is there to
 * show.
 */
export class DemoEmbeddingProvider implements EmbeddingProvider {
  readonly descriptor: ProviderDescriptor = describeDemoEmbedding();
  readonly dimensions = DEMO_EMBEDDING_DIMENSIONS;

  async embed(text: string): Promise<number[]> {
    return demoEmbed(text);
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    // Wrapped rather than passed by reference: `map` would hand demoEmbed the
    // index and the source array as extra arguments.
    return texts.map((text) => demoEmbed(text));
  }
}
