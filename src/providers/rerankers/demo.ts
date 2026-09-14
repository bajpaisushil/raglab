import type { ProviderDescriptor, RerankCandidate, RerankInput, RerankResult, Reranker } from '@/core/types';
import { contentTerms, isStopword, stem, tokenizeWords } from '@/core/util/text';
import { clamp } from '@/core/util/stats';

/**
 * A lexical stand-in for a cross-encoder reranker.
 *
 * A real reranker runs the query and the candidate through one transformer and
 * reads a relevance score off it, which is why it beats a bi-encoder: it can
 * see the interaction between the two texts. This does not do that. It scores
 * five surface signals that a cross-encoder happens to correlate with, which
 * is enough to demonstrate what reranking *does* to a result list — reordering,
 * rank movement, a rationale per candidate — without a model download.
 *
 * Being lexical, it cannot recognise a paraphrase, a synonym or an answer
 * stated in different words, so it will demote a semantically perfect chunk
 * that shares no vocabulary with the query.
 */

export const DEMO_RERANKER_ID = 'demo-lexical-rerank';

const DEMO_RERANKER_NOTES =
  'Lexical heuristic, NOT a trained cross-encoder: scores stemmed term coverage, term density, earliest match position, exact phrase presence and a boilerplate penalty. It cannot capture semantic relevance - a correct paraphrase that shares no words with the query scores zero. Runs locally; no text leaves this process.';

/**
 * Stated weights, summing to 1. Coverage dominates because "does this chunk
 * mention what was asked about at all" is the strongest lexical signal;
 * position and density are tie-breakers between chunks that all mention it.
 */
const WEIGHTS = { coverage: 0.45, phrase: 0.22, density: 0.18, position: 0.15 } as const;

/**
 * Matched query terms per 100 tokens at which density is considered saturated.
 * Distinct terms are counted, not occurrences: repeating one query word twenty
 * times is keyword stuffing, not relevance, and counting occurrences would let
 * a long padded chunk outscore a short precise one.
 */
const DENSITY_SATURATION = 6;
/**
 * Tokens from the start of a chunk within which a match still counts as "near
 * the top". Measured absolutely rather than as a fraction of the chunk, so a
 * long chunk cannot earn the bonus simply by being long.
 */
const POSITION_HORIZON = 60;
/** Subtracted from chunks that are mostly headings or navigation furniture. */
const BOILERPLATE_PENALTY = 0.12;

/**
 * Interrogatives and quantifiers that survive `contentTerms` but never appear
 * in the passage that answers them; counting them would make every candidate
 * look as if it were missing a query term.
 */
const QUESTION_WORDS = new Set(['what', 'which', 'whom', 'whose', 'whether', 'many', 'much']);

/**
 * A token plus, for hyphenated compounds, its parts. The shared tokenizer
 * keeps `carried-over` and `full-time` whole, so without this a query about
 * "carried-over leave" would not match a chunk that writes "carried over".
 */
function variantsOf(token: string): string[] {
  const variants = [stem(token)];
  if (token.includes('-')) {
    for (const part of token.split('-')) {
      if (part.length > 1 && !isStopword(part)) variants.push(stem(part));
    }
  }
  return variants;
}

function queryStemsFor(query: string): string[] {
  const out = new Set<string>();
  for (const term of contentTerms(query)) {
    if (QUESTION_WORDS.has(term)) continue;
    for (const variant of variantsOf(term)) {
      if (!QUESTION_WORDS.has(variant)) out.add(variant);
    }
  }
  return [...out];
}

export function describeDemoReranker(): ProviderDescriptor {
  return {
    id: DEMO_RERANKER_ID,
    label: 'Demo lexical reranker',
    kind: 'demo',
    isExternal: false,
    notes: DEMO_RERANKER_NOTES,
    available: true,
  };
}

interface Signals {
  coverage: number;
  matchedTerms: number;
  totalTerms: number;
  density: number;
  densityPer100: number;
  position: number;
  firstMatchToken: number | null;
  phrase: number;
  phraseHit: boolean;
  boilerplate: boolean;
  score: number;
}

/**
 * True when the text reads as headings/labels rather than prose: mostly short
 * lines that do not end in sentence punctuation. Such a chunk can match a query
 * term perfectly and still contain no answer.
 */
function looksLikeBoilerplate(text: string, tokenCount: number): boolean {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return true;
  const headingLike = lines.filter((line) => line.length < 60 && !/[.!?:;]$/.test(line)).length;
  return headingLike / lines.length > 0.6 && tokenCount < 60;
}

function scoreCandidate(text: string, queryStems: string[], queryBigrams: string[][]): Signals {
  const tokens = tokenizeWords(text);
  const stems = tokens.map(stem);
  const querySet = new Set(queryStems);

  const present = new Set<string>();
  let firstMatch = -1;
  tokens.forEach((token, index) => {
    const hit = variantsOf(token).filter((variant) => querySet.has(variant));
    if (hit.length === 0) return;
    hit.forEach((variant) => present.add(variant));
    if (firstMatch < 0) firstMatch = index;
  });

  const matchedTerms = present.size;
  const coverage = queryStems.length === 0 ? 0 : matchedTerms / queryStems.length;

  const densityPer100 = tokens.length === 0 ? 0 : (matchedTerms / tokens.length) * 100;
  const density = clamp(densityPer100 / DENSITY_SATURATION, 0, 1);

  // An answer stated near the top of a chunk is usually the answer; one
  // mentioned in the last line is usually a cross-reference.
  const position = firstMatch < 0 ? 0 : clamp(1 - firstMatch / POSITION_HORIZON, 0, 1);

  const phraseHit = queryBigrams.some((bigram) => containsSequence(stems, bigram));
  const phrase = queryBigrams.length === 0 ? 0 : phraseHit ? 1 : 0;

  const boilerplate = looksLikeBoilerplate(text, tokens.length);

  // With a one-word query there is no bigram to find, so that weight would be
  // dead. It is folded into coverage rather than silently lowering every score.
  const coverageWeight = queryBigrams.length === 0 ? WEIGHTS.coverage + WEIGHTS.phrase : WEIGHTS.coverage;

  const raw =
    coverageWeight * coverage + WEIGHTS.phrase * phrase + WEIGHTS.density * density + WEIGHTS.position * position;

  const score = clamp(raw - (boilerplate ? BOILERPLATE_PENALTY : 0), 0, 1);

  return {
    coverage,
    matchedTerms,
    totalTerms: queryStems.length,
    density,
    densityPer100,
    position,
    firstMatchToken: firstMatch < 0 ? null : firstMatch,
    phrase,
    phraseHit,
    boilerplate,
    score,
  };
}

/** Whether `needle` appears as a contiguous run inside `haystack`. */
function containsSequence(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    let hit = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        hit = false;
        break;
      }
    }
    if (hit) return true;
  }
  return false;
}

function rationaleFor(signals: Signals): string {
  if (signals.totalTerms === 0) {
    return 'query has no content terms after stopword removal, so every candidate scores the same; original order kept';
  }
  const parts: string[] = [`covers ${signals.matchedTerms}/${signals.totalTerms} query terms`];
  if (signals.matchedTerms === 0) {
    parts.push('no query term appears in this chunk');
    return parts.join('; ');
  }
  if (signals.phraseHit) parts.push('exact phrase match');
  parts.push(
    `${signals.density >= 0.6 ? 'dense' : 'sparse'} (${signals.densityPer100.toFixed(1)} matched terms/100tok)`,
  );
  if (signals.firstMatchToken !== null) {
    parts.push(`first match ${signals.firstMatchToken} token${signals.firstMatchToken === 1 ? '' : 's'} in`);
  }
  if (signals.boilerplate) parts.push('penalised as heading/boilerplate');
  return parts.join('; ');
}

export class DemoReranker implements Reranker {
  readonly descriptor: ProviderDescriptor = describeDemoReranker();

  async rerank(input: RerankInput): Promise<RerankResult[]> {
    const queryStems = queryStemsFor(input.query);
    // Bigrams come from the query as written, not from the deduplicated term
    // set, because an exact phrase is about adjacency and word order.
    const queryBigrams = buildBigrams(contentTerms(input.query).map(stem));

    const scored = input.candidates.map((candidate: RerankCandidate, index) => ({
      id: candidate.id,
      previousRank: index + 1, // 1-based, matching RetrievedChunk.rank
      signals: scoreCandidate(candidate.text, queryStems, queryBigrams),
    }));

    // Ties keep their incoming order, so an uninformative query leaves the
    // ranking exactly as retrieval produced it rather than shuffling it.
    const ordered = [...scored].sort((a, b) => b.signals.score - a.signals.score || a.previousRank - b.previousRank);

    // `topN` is a ceiling, so a finite one is honoured even at zero. Only an
    // absent or non-finite value means "no ceiling" — reading zero as "no
    // ceiling" would return the entire candidate list to a caller that asked
    // for none of it.
    const limit = Number.isFinite(input.topN)
      ? Math.min(Math.max(0, Math.floor(input.topN)), ordered.length)
      : ordered.length;

    return ordered.slice(0, limit).map((entry, index) => ({
      id: entry.id,
      rerankScore: Number(entry.signals.score.toFixed(4)),
      previousRank: entry.previousRank,
      newRank: index + 1,
      rationale: rationaleFor(entry.signals),
    }));
  }
}

/** Adjacent stemmed content-term pairs — the query's "phrases" for exact-match purposes. */
function buildBigrams(stems: string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i + 1 < stems.length; i += 1) out.push([stems[i], stems[i + 1]]);
  return out;
}

/** Stateless, so one instance serves every caller. */
export const demoReranker = new DemoReranker();
