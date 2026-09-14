import type { Chunk, ChunkSetStats, ChunkingConfig } from '@/core/types';
import { clamp, histogram, mean, median, quantile } from '@/core/util/stats';

const HISTOGRAM_BUCKETS = 12;

const round1 = (x: number): number => Math.round(x * 10) / 10;

/**
 * Size comparisons use whichever unit the config is expressed in, so the
 * "under min / over max" counts line up with the numbers the user typed.
 */
const sizeInConfigUnit = (chunk: Chunk, config: ChunkingConfig): number =>
  config.unit === 'tokens' ? chunk.estimatedTokens : chunk.characters;

export function computeChunkStats(chunks: Chunk[], config: ChunkingConfig): ChunkSetStats {
  const tokens = chunks.map((c) => c.estimatedTokens);
  const characters = chunks.map((c) => c.characters);
  const totalCharacters = characters.reduce((a, b) => a + b, 0);
  const totalTokens = tokens.reduce((a, b) => a + b, 0);
  const overlapCharacters = chunks.reduce((a, c) => a + c.overlapPrevChars, 0);
  // Overlap is measured on the *source* spans, so the ratio has to be taken
  // against source spans too. `characters` counts emitted text, which differs
  // once whitespace is collapsed or a heading breadcrumb is prepended.
  const spanCharacters = chunks.reduce((a, c) => a + Math.max(0, c.charEnd - c.charStart), 0);
  // `Math.min(...xs)` blows the call-stack argument limit on very large chunk
  // sets, so the extremes are folded instead of spread.
  const fold = (xs: number[], pick: (a: number, b: number) => number): number =>
    xs.length > 0 ? xs.reduce(pick) : 0;

  return {
    total: chunks.length,
    totalCharacters,
    totalTokens,
    avgCharacters: round1(mean(characters)),
    avgTokens: round1(mean(tokens)),
    minTokens: fold(tokens, (a, b) => Math.min(a, b)),
    maxTokens: fold(tokens, (a, b) => Math.max(a, b)),
    medianTokens: Math.round(median(tokens)),
    p90Tokens: Math.round(quantile(tokens, 0.9)),
    underMin: chunks.filter((c) => sizeInConfigUnit(c, config) < config.minChunkSize).length,
    overMax: chunks.filter((c) => sizeInConfigUnit(c, config) > config.maxChunkSize).length,
    withoutSection: chunks.filter((c) => !c.sectionId).length,
    withoutPage: chunks.filter((c) => c.metadata.page === undefined).length,
    // Overlap is duplicated text: the share of the covered source characters
    // that also appear in the preceding chunk.
    overlapRatio: spanCharacters > 0 ? clamp(overlapCharacters / spanCharacters, 0, 1) : 0,
    histogram: histogram(tokens, HISTOGRAM_BUCKETS),
  };
}
