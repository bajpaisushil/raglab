import type { ChunkingConfig, Diagnostic, ParsedDocument, SizeUnit } from '@/core/types';
import { DEFAULT_CHUNKING, diagnostic } from '@/core/types';
import { unitToCharacters } from '@/core/util/tokens';

/**
 * `fixed` is also the base module of the chunking package: it owns the plan
 * shape and the character budget every other strategy works in, so the four
 * strategies stay comparable and there are no import cycles
 * (fixed <- recursive <- structure, fixed <- sentence, all <- index).
 */

/**
 * A planned chunk, expressed purely as offsets into `ParsedDocument.text`.
 * Strategies only decide *where* to cut; `index.ts` turns plans into `Chunk`s
 * (text, blocks, metadata, overlap accounting).
 */
export interface ChunkPlan {
  /** Inclusive start offset into `doc.text`. */
  charStart: number;
  /** Exclusive end offset into `doc.text`. */
  charEnd: number;
  /** Section attributed by the strategy itself; otherwise resolved from blocks. */
  sectionId?: string;
  /** Heading breadcrumb to prepend to the chunk body (structure strategy only). */
  headingPrefix?: string;
}

export interface ChunkPlanResult {
  plans: ChunkPlan[];
  diagnostics: Diagnostic[];
}

/** All four size knobs resolved into a single character budget. */
export interface SizeBudget {
  chunkChars: number;
  overlapChars: number;
  minChars: number;
  maxChars: number;
}

export type ChunkPlanner = (
  doc: ParsedDocument,
  config: ChunkingConfig,
  budget: SizeBudget,
) => ChunkPlanResult;

/**
 * Everything downstream works in characters. When `unit` is `tokens` the
 * conversion goes through `unitToCharacters`, which is an approximation of an
 * approximation: `estimateTokens` is a blend of chars/3.8 and words*1.33 and is
 * only accurate to roughly +-12% on English prose. Token-unit sizing is
 * therefore a target, not a guarantee — a chunk asked for at 128 tokens may
 * measure 115 or 145. Every token number RAGLab renders is prefixed with `~`
 * for exactly this reason.
 */
export function resolveSizeBudget(config: ChunkingConfig): SizeBudget {
  const unit: SizeUnit = config.unit === 'tokens' ? 'tokens' : 'characters';
  /**
   * `unitToCharacters` floors a token budget at one character, which is right
   * for a size but wrong for a *zero*: an overlap of 0 tokens must stay 0, not
   * become a one-character overlap the user never asked for. Non-finite input
   * falls back to the documented default rather than propagating NaN through
   * every downstream comparison.
   */
  const toChars = (size: number, fallback: number): number => {
    const value = Number.isFinite(size) ? size : fallback;
    return value <= 0 ? 0 : unitToCharacters(value, unit);
  };

  const chunkChars = Math.max(1, toChars(config.chunkSize, DEFAULT_CHUNKING.chunkSize));
  return {
    chunkChars,
    overlapChars: Math.min(Math.max(0, chunkChars - 1), toChars(config.chunkOverlap, 0)),
    minChars: toChars(config.minChunkSize, 0),
    maxChars: Math.max(chunkChars, toChars(config.maxChunkSize, DEFAULT_CHUNKING.maxChunkSize)),
  };
}

/** Maximum distance a cut is allowed to travel to reach a word boundary. */
export const WORD_SNAP_LIMIT = 15;

const isSpace = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch);

/** True when cutting at `pos` does not land inside a word. */
export function isWordBoundary(text: string, pos: number): boolean {
  if (pos <= 0 || pos >= text.length) return true;
  return isSpace(text[pos - 1]) || isSpace(text[pos]);
}

/**
 * Move `pos` to the closest word boundary, but only if one is within `limit`
 * characters. Left is preferred on ties so the cut never grows the window.
 */
export function snapToWordBoundary(text: string, pos: number, limit = WORD_SNAP_LIMIT): number {
  if (isWordBoundary(text, pos)) return pos;
  for (let d = 1; d < limit; d += 1) {
    const left = pos - d;
    if (left > 0 && isWordBoundary(text, left)) return left;
    const right = pos + d;
    if (right < text.length && isWordBoundary(text, right)) return right;
  }
  return pos;
}

/**
 * Hard character windows with overlap. Cutting mid-word and mid-sentence is the
 * defining behaviour of this strategy — it exists so the playground can show
 * what naive splitting costs — so the only concession is an optional snap to a
 * nearby word boundary when `stripWhitespace` is on.
 */
export const planFixedChunks: ChunkPlanner = (doc, config, budget) => {
  const text = doc.text;
  const n = text.length;
  const plans: ChunkPlan[] = [];
  const diagnostics: Diagnostic[] = [];
  if (n === 0) return { plans, diagnostics };

  const size = Math.max(1, budget.chunkChars);
  const overlap = Math.max(0, Math.min(budget.overlapChars, size - 1));
  const snap = config.stripWhitespace;
  let midWordCuts = 0;
  let start = 0;
  let lastEnd = 0;

  while (start < n) {
    let end = Math.min(n, start + size);
    if (snap && end < n) {
      const snapped = snapToWordBoundary(text, end);
      // The cut has to advance past the previous chunk's end as well as past
      // this chunk's start. Without that, a word boundary just behind a small
      // window pins every subsequent window to the same stopping point and the
      // loop emits one near-duplicate chunk per character.
      if (snapped > start && snapped > lastEnd) end = snapped;
    }
    if (end < n && !isWordBoundary(text, end)) midWordCuts += 1;
    plans.push({ charStart: start, charEnd: end });
    lastEnd = end;
    if (end >= n) break;

    let next = end - overlap;
    if (snap && next > 0 && next < n) {
      const snapped = snapToWordBoundary(text, next);
      // Never snap forward past the cut itself: that would skip the characters
      // between `end` and the boundary entirely.
      if (snapped > start && snapped <= end) next = snapped;
    }
    // The window must always advance, even with a pathological size/overlap pair.
    start = next <= start ? start + 1 : next;
  }

  if (midWordCuts > 0) {
    diagnostics.push(
      diagnostic(
        'chunk.mid_word_boundaries',
        'info',
        `Fixed-size chunking cut ${midWordCuts} of ${plans.length} boundaries inside a word.`,
        'chunk',
        { strategy: 'fixed', midWordCuts, chunks: plans.length, snapEnabled: snap },
      ),
    );
  }

  return { plans, diagnostics };
};
