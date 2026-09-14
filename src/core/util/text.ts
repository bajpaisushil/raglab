/** Normalize line endings and strip zero-width/control junk from parsed text. */
export function normalizeText(input: string): string {
  return input
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .replace(/[​-‍﻿]/g, '')
    // Collapse 3+ blank lines to exactly one blank line.
    .replace(/\n{3,}/g, '\n\n')
    // Trim trailing spaces on each line without touching structure.
    .replace(/[ \t]+\n/g, '\n');
}

export function collapseWhitespace(input: string): string {
  return input.replace(/[ \t]+/g, ' ').replace(/\n[ \t]+/g, '\n').trim();
}

const STOPWORDS = new Set(
  ('a an the and or but if then than that this these those of in on at to for from by with without ' +
    'is are was were be been being do does did doing have has had having as it its it\'s they them their ' +
    'we our you your he she his her i me my not no so such can will would should could may might must ' +
    'about into over under again further once here there when where why how all any both each few more ' +
    'most other some only own same too very s t just don now')
    .split(/\s+/),
);

export const isStopword = (w: string): boolean => STOPWORDS.has(w);

/** Lowercase alphanumeric tokenization shared by BM25, the demo embedder and metrics. */
export function tokenizeWords(input: string): string[] {
  const matches = input.toLowerCase().match(/[a-z0-9][a-z0-9'’\-]*/g);
  return matches ? matches.map((w) => w.replace(/['’]s$/, '')) : [];
}

/** Content words only — stopwords removed, single characters dropped. */
export function contentTerms(input: string): string[] {
  return tokenizeWords(input).filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

/**
 * Very small suffix stemmer (Porter-lite). Enough to make `leave`/`leaves` and
 * `employee`/`employees` match for lexical scoring, without a dependency.
 */
export function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && (w.endsWith('sses') || w.endsWith('shes') || w.endsWith('ches'))) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed') && !w.endsWith('eed')) return w.slice(0, -2);
  return w;
}

export const stemAll = (words: string[]): string[] => words.map(stem);

/**
 * Sentence segmentation that respects common abbreviations, decimals and
 * enumerated list markers. Returns [start, end) offsets into `text`.
 */
export function splitSentences(text: string): { text: string; start: number; end: number }[] {
  const ABBREV = /\b(?:[A-Z]|Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|approx|no|fig|eq|al|inc|ltd|co|dept)\.$/i;
  const out: { text: string; start: number; end: number }[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const isTerminator = ch === '.' || ch === '!' || ch === '?';
    const isHardBreak = ch === '\n' && text[i + 1] === '\n';
    if (!isTerminator && !isHardBreak) continue;

    if (isTerminator) {
      const before = text.slice(Math.max(0, i - 12), i + 1);
      // Skip decimals like `3.5` and version strings like `v1.2`.
      if (/\d$/.test(text.slice(0, i)) && /^\d/.test(text.slice(i + 1, i + 2))) continue;
      if (ABBREV.test(before.trimStart())) continue;
      // Require whitespace or end-of-string after the terminator.
      let j = i + 1;
      while (j < text.length && (text[j] === '"' || text[j] === "'" || text[j] === ')' || text[j] === ']')) j += 1;
      if (j < text.length && !/\s/.test(text[j])) continue;
      i = j - 1;
    }

    const end = i + 1;
    const slice = text.slice(start, end);
    if (slice.trim()) out.push({ text: slice.trim(), start, end });
    start = end;
  }
  const tail = text.slice(start);
  if (tail.trim()) out.push({ text: tail.trim(), start, end: text.length });
  return out;
}

/** Truncate for display/logging without splitting a word mid-way. */
export function excerpt(text: string, max = 120): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/** Character 3-gram set, used for near-duplicate detection. */
export function trigrams(input: string): Set<string> {
  const s = input.toLowerCase().replace(/\s+/g, ' ').trim();
  const out = new Set<string>();
  for (let i = 0; i + 3 <= s.length; i += 1) out.add(s.slice(i, i + 3));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  small.forEach((x) => {
    if (large.has(x)) inter += 1;
  });
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}
