import type { Diagnostic } from '@/core/types';
import { DEFAULT_CHUNKING, diagnostic } from '@/core/types';
import type { ChunkPlan, ChunkPlanner } from './fixed';
import { snapToWordBoundary } from './fixed';

/** A half-open range of `doc.text`. */
export interface TextSpan {
  start: number;
  end: number;
}

export interface RecursiveOptions {
  separators: string[];
  /** Character budget for the *content* of a window, excluding the overlap tail. */
  chunkChars: number;
  overlapChars: number;
  snapWords: boolean;
}

/** Split [start,end) into windows of at most `budget`, losing nothing. */
function hardCut(start: number, end: number, budget: number): TextSpan[] {
  const step = Math.max(1, budget);
  const out: TextSpan[] = [];
  for (let s = start; s < end; s += step) out.push({ start: s, end: Math.min(end, s + step) });
  return out;
}

/**
 * Split on `sep`, keeping the separator attached to the piece it terminates so
 * that concatenating the pieces reproduces [start,end) exactly.
 */
function splitOnSeparator(text: string, start: number, end: number, sep: string): TextSpan[] {
  const out: TextSpan[] = [];
  let cursor = start;
  let idx = text.indexOf(sep, cursor);
  while (idx !== -1 && idx + sep.length <= end) {
    const pieceEnd = idx + sep.length;
    out.push({ start: cursor, end: pieceEnd });
    cursor = pieceEnd;
    idx = text.indexOf(sep, cursor);
  }
  if (cursor < end) out.push({ start: cursor, end });
  return out;
}

/**
 * LangChain-style recursive character splitting: take the most-preferred
 * separator that actually divides the range, then recurse into any piece that
 * is still oversized using the next separator down. The conventional final `''`
 * separator means "give up and hard-cut".
 */
export function splitRange(
  text: string,
  start: number,
  end: number,
  separators: string[],
  budget: number,
): TextSpan[] {
  if (end <= start) return [];
  // A non-finite budget must not silently swallow the range: treat it as "no
  // ceiling" so the range comes back whole instead of disappearing.
  const limit = Number.isFinite(budget) ? Math.max(1, Math.floor(budget)) : end - start;
  if (end - start <= limit) return [{ start, end }];
  const usable = separators.filter((sep) => typeof sep === 'string');
  if (usable.length === 0) return [{ start, end }]; // no '' separator: leave it oversized, honestly
  const [sep, ...rest] = usable;
  if (sep === '') return hardCut(start, end, limit);

  const pieces = splitOnSeparator(text, start, end, sep);
  if (pieces.length <= 1) return splitRange(text, start, end, rest, limit);

  const out: TextSpan[] = [];
  for (const piece of pieces) {
    if (piece.end - piece.start <= limit) out.push(piece);
    else out.push(...splitRange(text, piece.start, piece.end, rest, limit));
  }
  return out;
}

/** Greedily glue adjacent pieces together while they fit the budget. */
export function mergeSpans(spans: TextSpan[], budget: number): TextSpan[] {
  const limit = Number.isFinite(budget) ? budget : Number.POSITIVE_INFINITY;
  const out: TextSpan[] = [];
  for (const span of spans) {
    const last = out[out.length - 1];
    if (last && span.end - last.start <= limit) last.end = span.end;
    else out.push({ start: span.start, end: span.end });
  }
  return out;
}

/**
 * Plan a single range. Windows tile the range exactly; overlap is then added by
 * pulling each window's start backwards into its predecessor, which is the only
 * place source characters are intentionally duplicated.
 */
export function planRecursiveRange(text: string, start: number, end: number, opts: RecursiveOptions): ChunkPlan[] {
  if (end <= start) return [];
  const chunkChars = Number.isFinite(opts.chunkChars)
    ? Math.max(1, Math.floor(opts.chunkChars))
    : DEFAULT_CHUNKING.chunkSize;
  const requested = Number.isFinite(opts.overlapChars) ? Math.floor(opts.overlapChars) : 0;
  const overlap = Math.max(0, Math.min(requested, chunkChars - 1));
  // The overlap tail counts towards the target size (as in LangChain), so the
  // merged content budget is the target minus the overlap it will carry.
  const contentBudget = Math.max(1, chunkChars - overlap);

  const pieces = splitRange(text, start, end, opts.separators, contentBudget);
  const windows = mergeSpans(pieces, contentBudget);

  return windows.map((w, i) => {
    if (i === 0 || overlap === 0) return { charStart: w.start, charEnd: w.end };
    const prev = windows[i - 1];
    // A window can be far shorter than the target (a one-line heading, a short
    // paragraph that would not fit with its neighbour). Pulling the full overlap
    // back over such a window would place the whole of it inside this chunk,
    // leaving a predecessor that is 100% duplicated text. The overlap therefore
    // never takes more than half of the window it reaches into.
    const pull = Math.min(overlap, Math.floor((prev.end - prev.start) / 2));
    let overlapStart = Math.max(prev.start, w.start - pull);
    if (opts.snapWords && overlapStart > start) {
      const snapped = snapToWordBoundary(text, overlapStart);
      // The snap may only move the *overlap tail*, never the window itself:
      // inside a long unbroken run the nearest boundary can lie past `w.start`,
      // and taking it would leave the characters between the previous window's
      // end and that boundary in no chunk at all.
      if (snapped > prev.start && snapped <= w.start) overlapStart = snapped;
    }
    return { charStart: overlapStart, charEnd: w.end };
  });
}

export const planRecursiveChunks: ChunkPlanner = (doc, config, budget) => {
  const diagnostics: Diagnostic[] = [];
  const configured = Array.isArray(config.separators) ? config.separators.filter((s) => typeof s === 'string') : [];
  const separators = configured.length > 0 ? configured : DEFAULT_CHUNKING.separators;

  const plans = planRecursiveRange(doc.text, 0, doc.text.length, {
    separators,
    chunkChars: budget.chunkChars,
    overlapChars: budget.overlapChars,
    snapWords: config.stripWhitespace,
  });

  // Without a '' separator the splitter cannot break an unseparated run, so it
  // is possible to emit a window larger than the target. Say so rather than
  // silently cutting.
  const oversized = plans.filter((p) => p.charEnd - p.charStart > budget.chunkChars).length;
  if (oversized > 0 && !separators.includes('')) {
    diagnostics.push(
      diagnostic(
        'chunk.separator_exhausted',
        'info',
        `${oversized} chunk(s) exceed the target size because no configured separator divides them. Add '' to the separator list to allow hard cuts.`,
        'chunk',
        { strategy: 'recursive', oversized, separators },
      ),
    );
  }

  // The overlap is capped at half of the window it reaches into, so a document
  // of short paragraphs gets less overlap than was asked for. Report it instead
  // of letting the Chunk Inspector quietly disagree with the control panel.
  if (budget.overlapChars > 0) {
    // Compared against half the request, so that a word-boundary snap of a few
    // characters does not raise a warning on every ordinary document.
    const floor = budget.overlapChars / 2;
    const short = plans.filter((p, i) => i > 0 && plans[i - 1].charEnd - p.charStart < floor).length;
    if (short > 0) {
      diagnostics.push(
        diagnostic(
          'chunk.overlap_reduced',
          'info',
          `${short} of ${Math.max(0, plans.length - 1)} chunk boundaries carry less than half the configured overlap of ${budget.overlapChars} characters, because the preceding piece was too short to give that much away without being duplicated whole.`,
          'chunk',
          { strategy: 'recursive', boundaries: short, overlapChars: budget.overlapChars },
        ),
      );
    }
  }

  return { plans, diagnostics };
};
