/**
 * Section-tree inference, plus the document-assembly helpers every parser
 * shares.
 *
 * The assembly helpers live in this module rather than in `document/index.ts`
 * so the dependency graph stays acyclic: parsers import this leaf module, the
 * parser registry imports the parsers, and `document/index.ts` imports the
 * registry. Putting them in `document/index.ts` would make parsers and the
 * registry mutually dependent.
 */
import type {
  AssignedMetadata,
  Attributed,
  Diagnostic,
  DocumentBlock,
  DocumentBlockType,
  DocumentFormat,
  DocumentSection,
  ExtractedFacts,
  InferredStructure,
  ParsedDocument,
  ProvenanceKind,
} from '@/core/types';
import { diagnostic, inferred as attributeInferred } from '@/core/types';
import { seqId } from '@/core/util/ids';
import { clamp, mean } from '@/core/util/stats';
import { collapseWhitespace, excerpt, normalizeText, tokenizeWords } from '@/core/util/text';
import { estimateTokens } from '@/core/util/tokens';

// ---------------------------------------------------------------------------
// Block assembly — the charStart/charEnd invariant lives here
// ---------------------------------------------------------------------------

/** Separator written between blocks when composing `ParsedDocument.text`. */
export const BLOCK_SEPARATOR = '\n\n';

/**
 * Confidences are rounded before they leave this module: they are estimates to
 * two significant figures at best, and binary floating point otherwise reports
 * them as 0.9499999999999998, which reads like a precision RAGLab does not have.
 */
const round3 = (x: number): number => Math.round(x * 1000) / 1000;

export interface BlockDraft {
  type: DocumentBlockType;
  text: string;
  level?: number;
  page?: number;
  /** 0..1 confidence in `type`/`level`. */
  confidence: number;
  detector: string;
  /** Defaults to `inferred`; block types read straight from markup are still inferred. */
  kind?: ProvenanceKind;
  bbox?: { x0: number; y0: number; x1: number; y1: number };
}

/**
 * Accumulates blocks and the document text together so offsets are recorded as
 * the text is built. Searching for a block's text after the fact would pick the
 * wrong occurrence whenever a line repeats (page headers, list markers, "Yes").
 */
export class BlockBuilder {
  private readonly parts: string[] = [];

  private readonly built: DocumentBlock[] = [];

  private cursor = 0;

  constructor(private readonly idPrefix: string = 'blk') {}

  /** Returns the created block, or null when the draft normalized to empty. */
  push(draft: BlockDraft): DocumentBlock | null {
    const text = normalizeText(draft.text).trim();
    if (!text) return null;

    if (this.built.length > 0) {
      this.parts.push(BLOCK_SEPARATOR);
      this.cursor += BLOCK_SEPARATOR.length;
    }
    const charStart = this.cursor;
    this.parts.push(text);
    this.cursor += text.length;

    const block: DocumentBlock = {
      id: seqId(this.idPrefix),
      type: draft.type,
      text,
      order: this.built.length,
      charStart,
      charEnd: this.cursor,
      provenance: {
        kind: draft.kind ?? 'inferred',
        confidence: round3(clamp(draft.confidence, 0, 1)),
        detector: draft.detector,
      },
    };
    if (draft.level !== undefined) block.level = draft.level;
    if (draft.page !== undefined) block.page = draft.page;
    if (draft.bbox) block.bbox = draft.bbox;

    this.built.push(block);
    return block;
  }

  get blocks(): DocumentBlock[] {
    return this.built;
  }

  get text(): string {
    return this.parts.join('');
  }

  get isEmpty(): boolean {
    return this.built.length === 0;
  }
}

/**
 * Guards the contract that `text.slice(charStart, charEnd) === block.text`.
 * Returns an error diagnostic instead of throwing: a parse that produced usable
 * text is still worth showing, it just cannot be trusted for offset mapping.
 */
export function verifyBlockOffsets(
  blocks: DocumentBlock[],
  text: string,
  stage = 'parse',
): Diagnostic[] {
  const mismatched: number[] = [];
  for (const block of blocks) {
    if (text.slice(block.charStart, block.charEnd) !== block.text) mismatched.push(block.order);
  }
  if (mismatched.length === 0) return [];
  return [
    diagnostic(
      'parse.offset_mismatch',
      'error',
      `${mismatched.length} block offset(s) do not line up with the document text; chunk-to-block mapping is unreliable for this document.`,
      stage,
      { blockOrders: mismatched.slice(0, 10), totalBlocks: blocks.length },
    ),
  ];
}

// ---------------------------------------------------------------------------
// Line-level heading cues, shared by the txt and pdf parsers
// ---------------------------------------------------------------------------

export interface HeadingCue {
  /** Suggested heading depth, 1 = top level. */
  level: number;
  /** 0..1 strength of the cue, before a parser maps it into its own range. */
  score: number;
  /** Which cue fired, e.g. `numbered`, `all-caps`. */
  cue: string;
}

// Numeric prefixes are deliberately absent: "1. Introduction" is far more often
// a heading than a list item, and the numbered cue below grades it on its own.
const BULLET_START = /^\s*(?:[-*+•·–—]|\(?[a-z][.)])\s+/;
const SENTENCE_END = /[.!?,;]$/;
const SECTION_WORD = /^(chapter|section|part|appendix|annex|article|schedule|exhibit)\b/i;

/**
 * Scores how heading-like a single line is using only cues that survive plain
 * text extraction (no fonts, no sizes). Callers map `score` into their own
 * confidence range — these cues are much weaker in a PDF than in a .txt file's
 * deliberately typed structure, and weaker still than real markup.
 */
export function analyzeHeadingLine(
  line: string,
  opts: { followedByBlank?: boolean; followedByProse?: boolean } = {},
): HeadingCue | null {
  const text = line.trim();
  if (!text) return null;
  // Headings are short. 90 chars is roughly one printed line at body size.
  if (text.length > 90) return null;
  // "- item" / "a) item" are list markers, never headings.
  if (BULLET_START.test(text)) return null;
  const words = text.split(/\s+/);
  if (words.length > 14) return null;
  if (!/[A-Za-z0-9]/.test(text[0] ?? '')) return null;
  if (SENTENCE_END.test(text)) {
    // A trailing period is allowed only for pure numbering like "3. Scope".
    if (!/^\d+[.)]\s+\S/.test(text) || /[.!?,;]$/.test(text.replace(/^\d+[.)]\s+/, ''))) return null;
  }
  // Comma-heavy long lines read as prose even when they lack a full stop.
  if (words.length >= 8 && text.includes(',')) return null;

  const letters = text.replace(/[^A-Za-z]/g, '');
  const candidates: HeadingCue[] = [];

  const numbered = /^(\d+(?:\.\d+)*)[.)]?\s+(\S.*)$/.exec(text);
  if (numbered) {
    const depth = numbered[1].split('.').length;
    // "1. open the portal" reads as an ordered list item; a numbered heading
    // capitalises. Multi-part numbering ("2.1 Scope") is heading convention.
    const listLike = depth === 1 && /^[a-z]/.test(numbered[2]);
    candidates.push({ level: Math.min(6, depth), score: listLike ? 0.4 : 0.75, cue: 'numbered' });
  }
  if (SECTION_WORD.test(text)) {
    candidates.push({ level: 1, score: 0.78, cue: 'section-keyword' });
  }
  if (/^([IVXLC]{1,6})[.)]\s+\S/.test(text)) {
    candidates.push({ level: 1, score: 0.6, cue: 'roman-numeral' });
  }
  if (letters.length >= 2 && text === text.toUpperCase() && text.length <= 70) {
    candidates.push({ level: 1, score: 0.7, cue: 'all-caps' });
  }

  const significant = words.filter((w) => /[A-Za-z]/.test(w) && w.length > 2);
  if (significant.length >= 2) {
    const capitalized = significant.filter((w) => /^[A-Z]/.test(w)).length;
    if (capitalized / significant.length >= 0.6) {
      candidates.push({ level: 2, score: 0.5, cue: 'title-case' });
    }
  }
  // Shortness alone is the weakest cue there is: a wrapped prose fragment, a
  // log line and a table cell are all short. Require the line to *start* like a
  // heading (capital or number) and to carry at least two characters, otherwise
  // every short lowercase line in a .txt or .log file is promoted.
  if (
    text.length >= 2 &&
    text.length <= 60 &&
    !SENTENCE_END.test(text) &&
    /^[\p{Lu}\p{N}]/u.test(text)
  ) {
    candidates.push({ level: 2, score: 0.35, cue: 'short-line' });
  }

  if (candidates.length === 0) return null;
  const cue = candidates.reduce((a, b) => (b.score > a.score ? b : a));
  let score = cue.score;
  if (opts.followedByBlank) score += 0.1;
  if (opts.followedByProse) score += 0.05;
  if (text.endsWith(':')) score -= 0.1; // "Requirements:" is often a lead-in, not a heading
  // Rounded so callers can compare against a threshold without binary
  // floating-point drift (0.35 + 0.1 is 0.44999999999999996).
  return { ...cue, score: Math.round(clamp(score, 0, 1) * 1000) / 1000 };
}

// ---------------------------------------------------------------------------
// Language + document-type heuristics
// ---------------------------------------------------------------------------

/**
 * ASCII-only function words. `tokenizeWords` strips accented characters, so
 * accented markers (für, não, é) would never match and are deliberately absent.
 * That makes this a weak signal, which is why confidence is capped well below 1.
 */
const LANGUAGE_MARKERS: Record<string, string[]> = {
  en: ['the', 'and', 'of', 'to', 'in', 'is', 'that', 'for', 'with', 'are', 'this', 'from', 'not', 'by', 'have', 'which', 'their', 'been', 'will', 'shall'],
  es: ['el', 'la', 'los', 'las', 'de', 'del', 'que', 'en', 'por', 'para', 'con', 'una', 'como', 'pero', 'sus', 'se', 'al', 'lo', 'este', 'esta'],
  fr: ['le', 'la', 'les', 'des', 'de', 'du', 'et', 'dans', 'que', 'qui', 'pour', 'pas', 'sur', 'avec', 'cette', 'nous', 'vous', 'leur', 'aussi', 'est'],
  de: ['der', 'die', 'das', 'und', 'den', 'dem', 'des', 'von', 'zu', 'mit', 'sich', 'auf', 'ist', 'im', 'nicht', 'auch', 'werden', 'sind', 'oder', 'eine'],
  pt: ['de', 'do', 'da', 'dos', 'das', 'que', 'em', 'um', 'uma', 'para', 'com', 'os', 'as', 'no', 'na', 'se', 'por', 'mais', 'sobre', 'pelo'],
};

const LANGUAGE_SETS: [string, Set<string>][] = Object.entries(LANGUAGE_MARKERS).map(
  ([code, words]) => [code, new Set(words)],
);

/**
 * Stopword-ratio language guess over the five languages in `LANGUAGE_MARKERS`.
 * Returns undefined when there is too little text, or when no supported
 * language clears the ratio floor — a document in Italian, Dutch or Japanese
 * must not be labelled English just because English is the default guess, so
 * the field is simply left unset rather than filled with a fabricated value.
 */
export function detectLanguage(text: string): Attributed<string> | undefined {
  const tokens = tokenizeWords(text.slice(0, 8000));
  // Below ~40 tokens the ratios are dominated by noise and say nothing useful.
  if (tokens.length < 40) return undefined;

  const scores = LANGUAGE_SETS.map(([code, set]) => {
    let hits = 0;
    for (const token of tokens) if (set.has(token)) hits += 1;
    return { code, ratio: hits / tokens.length };
  }).sort((a, b) => b.ratio - a.ratio);

  const best = scores[0];
  const second = scores[1] ?? { code: '', ratio: 0 };
  if (!best || best.ratio < 0.05) return undefined;
  const margin = best.ratio > 0 ? (best.ratio - second.ratio) / best.ratio : 0;
  // Capped at 0.85: a function-word ratio can never establish a language for
  // certain, especially for the heavily overlapping Romance vocabularies.
  const confidence = round3(clamp(0.3 + 0.45 * margin + best.ratio, 0, 0.85));
  return attributeInferred(best.code, confidence, 'language-stopword-ratio');
}

const DOCUMENT_TYPE_CUES: { type: string; patterns: RegExp[] }[] = [
  { type: 'policy', patterns: [/\bpolic(?:y|ies)\b/i, /\bcode of conduct\b/i, /\bguidelines?\b/i, /\bmust comply\b/i, /\bcompliance\b/i, /\bemployees? (?:are|must|may)\b/i] },
  { type: 'manual', patterns: [/\bmanual\b/i, /\bhandbook\b/i, /\buser guide\b/i, /\bgetting started\b/i, /\binstallation\b/i, /\bstep \d\b/i, /\btroubleshooting\b/i] },
  { type: 'report', patterns: [/\breport\b/i, /\bexecutive summary\b/i, /\bquarterly\b/i, /\bfiscal year\b/i, /\bfindings\b/i, /\bmethodology\b/i, /\bkey metrics\b/i] },
  { type: 'contract', patterns: [/\bagreement\b/i, /\bhereby\b/i, /\bwhereas\b/i, /\bthe parties\b/i, /\bterms and conditions\b/i, /\bindemnif/i, /\bliabilit(?:y|ies)\b/i, /\bgoverning law\b/i] },
  { type: 'faq', patterns: [/\bfaq\b/i, /\bfrequently asked\b/i, /^q[:.]\s/im, /^question[:.]\s/im, /\bhow do i\b/i] },
  { type: 'specification', patterns: [/\bspecifications?\b/i, /\brequirements?\b/i, /\bthe system (?:shall|must)\b/i, /\bapi\b/i, /\bendpoint\b/i, /\brfc\s*\d/i, /\bschema\b/i] },
  { type: 'article', patterns: [/\babstract\b/i, /\bintroduction\b/i, /\bconclusions?\b/i, /\breferences\b/i, /\bet al\b/i, /\bpublished\b/i] },
];

/** Keyword vote over the title plus the opening of the document. */
export function detectDocumentType(title: string, body: string): Attributed<string> | undefined {
  const head = body.slice(0, 2000);
  if (head.trim().length < 40) return undefined;

  const scored = DOCUMENT_TYPE_CUES.map(({ type, patterns }) => {
    let score = 0;
    for (const pattern of patterns) {
      if (title && pattern.test(title)) score += 3; // a cue in the title is far more telling
      if (pattern.test(head)) score += 1;
    }
    return { type, score };
  }).sort((a, b) => b.score - a.score);

  const best = scored[0];
  if (best.score < 2) return undefined;
  const second = scored[1];
  let confidence = clamp(0.2 + 0.08 * best.score, 0, 0.7);
  if (second.score > 0 && second.score / best.score > 0.7) confidence *= 0.7; // ambiguous vote
  return attributeInferred(best.type, round3(confidence), 'document-type-keyword-vote');
}

// ---------------------------------------------------------------------------
// Section tree
// ---------------------------------------------------------------------------

const IMPLICIT_SECTION_TITLE = 'Document body';

/**
 * Floor reported as `structureConfidence` when a document yielded blocks but no
 * headings at all. It is a floor, not a measurement: nothing was detected, so
 * the only honest statement is "almost no confidence in a section tree".
 */
const NO_HEADING_CONFIDENCE = 0.12;

const isHeadingBlock = (b: DocumentBlock): boolean => b.type === 'heading' || b.type === 'title';

const rawLevelOf = (b: DocumentBlock): number =>
  b.type === 'title' ? 1 : Math.min(9, Math.max(1, Math.round(b.level ?? 1)));

function sectionTitleOf(text: string): string {
  const clean = collapseWhitespace(text).replace(/\s*:$/, '');
  return clean.length > 160 ? excerpt(clean, 160) : clean;
}

/** Depth-first list of every section in the tree, roots first. */
export function flattenSections(sections: DocumentSection[]): DocumentSection[] {
  const out: DocumentSection[] = [];
  const walk = (list: DocumentSection[]) => {
    for (const s of list) {
      out.push(s);
      walk(s.children);
    }
  };
  walk(sections);
  return out;
}

function inferTitleFromBlocks(blocks: DocumentBlock[]): Attributed<string> | undefined {
  const titleBlock = blocks.find((b) => b.type === 'title');
  if (titleBlock) {
    return attributeInferred(
      sectionTitleOf(titleBlock.text),
      round3(clamp(titleBlock.provenance.confidence, 0, 0.95)),
      'title-from-title-block',
    );
  }
  const h1 = blocks.find((b) => b.type === 'heading' && rawLevelOf(b) === 1);
  if (h1) {
    // A first-level heading is usually, but not always, the document's title.
    return attributeInferred(
      sectionTitleOf(h1.text),
      round3(clamp(h1.provenance.confidence * 0.85, 0, 0.9)),
      'title-from-first-level-1-heading',
    );
  }
  return undefined;
}

export function inferStructure(
  blocks: DocumentBlock[],
  text: string,
): { sections: DocumentSection[]; inferred: InferredStructure; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const headingBlocks = blocks.filter(isHeadingBlock);
  const title = inferTitleFromBlocks(blocks);

  const sections: DocumentSection[] = [];
  const open: { section: DocumentSection; raw: number }[] = [];
  const jumps: { from: number; to: number; title: string }[] = [];
  let implicit: DocumentSection | null = null;

  const extendOpen = (charEnd: number) => {
    for (const entry of open) {
      entry.section.charEnd = Math.max(entry.section.charEnd, charEnd);
    }
  };

  for (const block of blocks) {
    if (!isHeadingBlock(block)) {
      if (open.length > 0) {
        const target = open[open.length - 1].section;
        target.blockIds.push(block.id);
        extendOpen(block.charEnd);
        continue;
      }
      if (!implicit) {
        implicit = {
          id: seqId('sec'),
          title: title?.value ?? IMPLICIT_SECTION_TITLE,
          level: 1,
          page: block.page,
          blockIds: [],
          children: [],
          path: [title?.value ?? IMPLICIT_SECTION_TITLE],
          charStart: block.charStart,
          charEnd: block.charEnd,
          // No heading produced this section; RAGLab invented it to hold the
          // pre-heading body. Lower still when the file has no headings at all.
          confidence: headingBlocks.length > 0 ? 0.5 : 0.3,
        };
        sections.push(implicit);
      }
      implicit.blockIds.push(block.id);
      implicit.charEnd = Math.max(implicit.charEnd, block.charEnd);
      continue;
    }

    const raw = rawLevelOf(block);
    while (open.length > 0 && open[open.length - 1].raw >= raw) open.pop();
    const parent = open.length > 0 ? open[open.length - 1] : undefined;

    const parentRaw = parent ? parent.raw : 0;
    // Only a jump *below an existing heading* is a hole in the tree. A document
    // whose top-level headings all declare level 2 or 3 is perfectly consistent;
    // reporting every one of those as a "level 0 to level 2" jump would be noise.
    if (parent && raw > parentRaw + 1) {
      jumps.push({ from: parentRaw, to: raw, title: sectionTitleOf(block.text) });
    }
    // Clamp instead of honouring the declared level: an h1 -> h3 jump would
    // otherwise leave a hole in the tree that breadcrumbs cannot describe.
    const level = parent ? Math.min(raw, parent.section.level + 1) : 1;
    const sectionTitle = sectionTitleOf(block.text) || `Untitled section ${flattenSections(sections).length + 1}`;

    const section: DocumentSection = {
      id: seqId('sec'),
      title: sectionTitle,
      level,
      page: block.page,
      blockIds: [],
      headingBlockId: block.id,
      parentId: parent?.section.id,
      children: [],
      path: parent ? [...parent.section.path, sectionTitle] : [sectionTitle],
      charStart: block.charStart,
      charEnd: block.charEnd,
      // A child can never be more trustworthy than the heading chain above it.
      confidence: round3(
        Math.min(block.provenance.confidence, parent ? parent.section.confidence : 1),
      ),
    };

    if (parent) parent.section.children.push(section);
    else sections.push(section);

    open.push({ section, raw });
    extendOpen(block.charEnd);
  }

  // The implicit section borrows the document title, which collides when that
  // title was itself read off the first heading. Fall back to a neutral name so
  // breadcrumbs stay distinguishable.
  const preamble = implicit;
  if (preamble && preamble.title !== IMPLICIT_SECTION_TITLE) {
    const clash = flattenSections(sections).some(
      (s) => s.id !== preamble.id && s.title === preamble.title,
    );
    if (clash) {
      preamble.title = IMPLICIT_SECTION_TITLE;
      preamble.path = [IMPLICIT_SECTION_TITLE];
    }
  }

  const all = flattenSections(sections);
  const maxHeadingDepth = all.reduce((m, s) => Math.max(m, s.headingBlockId ? s.level : 0), 0);

  // --- aggregate confidence ------------------------------------------------
  const headingConfidences = headingBlocks.map((b) => b.provenance.confidence);
  const nonHeadingCount = blocks.length - headingBlocks.length;
  const assignedCount = all
    .filter((s) => s.headingBlockId)
    .reduce((n, s) => n + s.blockIds.length, 0);
  const coverage = nonHeadingCount > 0 ? assignedCount / nonHeadingCount : 0;
  // A 200-block document with two headings has barely been structured, so
  // reward heading density relative to document size as well as raw confidence.
  const density = clamp(headingBlocks.length / Math.max(3, blocks.length * 0.08), 0, 1);
  let structureConfidence: number;
  if (blocks.length === 0) {
    // Nothing was parsed, so there is no structure to be confident about.
    structureConfidence = 0;
  } else if (headingBlocks.length === 0) {
    // A flat document still has one usable fact — the body is one span — but
    // nothing was actually detected, hence the floor rather than a measurement.
    structureConfidence = NO_HEADING_CONFIDENCE;
  } else {
    structureConfidence = round3(
      clamp(mean(headingConfidences) * (0.55 + 0.3 * coverage + 0.15 * density), 0, 1),
    );
  }

  const inferredStructure: InferredStructure = {
    headingCount: headingBlocks.length,
    maxHeadingDepth,
    structureConfidence,
  };
  if (title) inferredStructure.title = title;
  const language = detectLanguage(text);
  if (language) inferredStructure.language = language;
  const documentType = detectDocumentType(title?.value ?? '', text);
  if (documentType) inferredStructure.documentType = documentType;

  // --- diagnostics ---------------------------------------------------------
  if (blocks.length === 0) {
    diagnostics.push(
      diagnostic(
        'structure.no_blocks',
        'warn',
        'The parser produced no content blocks, so there is no section tree and nothing to chunk.',
        'parse',
        { characters: text.length },
      ),
    );
  } else if (headingBlocks.length === 0) {
    diagnostics.push(
      diagnostic(
        'structure.no_headings',
        'warn',
        'No headings were detected, so the whole document is treated as a single section. Structure-aware chunking will behave like recursive chunking here.',
        'parse',
        { blocks: blocks.length },
      ),
    );
  }

  if (text.length > 0) {
    const leaves = all.filter((s) => s.children.length === 0);
    const dominant = leaves
      .map((s) => ({ section: s, coverage: (s.charEnd - s.charStart) / text.length }))
      .sort((a, b) => b.coverage - a.coverage)[0];
    if (dominant && dominant.coverage > 0.9) {
      diagnostics.push(
        diagnostic(
          'structure.single_section_dominant',
          'warn',
          `One section covers ${Math.round(dominant.coverage * 100)}% of the document, so section metadata will not discriminate between chunks.`,
          'parse',
          { sectionTitle: excerpt(dominant.section.title, 60), coverage: Number(dominant.coverage.toFixed(3)) },
        ),
      );
    }
  }

  if (jumps.length > 0) {
    diagnostics.push(
      diagnostic(
        'structure.heading_level_jump',
        'info',
        `${jumps.length} heading level jump(s) were clamped to keep the section tree well formed (for example level ${jumps[0].from || 0} to level ${jumps[0].to}).`,
        'parse',
        { count: jumps.length, examples: jumps.slice(0, 5).map((j) => ({ from: j.from, to: j.to, heading: excerpt(j.title, 60) })) },
      ),
    );
  }

  const empty = all.filter((s) => s.blockIds.length === 0 && s.children.length === 0);
  if (empty.length > 0) {
    diagnostics.push(
      diagnostic(
        'structure.empty_section',
        'info',
        `${empty.length} section(s) have a heading but no body content; chunks will never carry them as a section label.`,
        'parse',
        { count: empty.length, examples: empty.slice(0, 5).map((s) => excerpt(s.title, 60)) },
      ),
    );
  }

  return { sections, inferred: inferredStructure, diagnostics };
}

/** Maps each block id to the id of the innermost section containing it. */
export function assignBlockSections(
  blocks: DocumentBlock[],
  sections: DocumentSection[],
): Map<string, string> {
  const owner = new Map<string, string>();
  const walk = (list: DocumentSection[]) => {
    for (const section of list) {
      if (section.headingBlockId) owner.set(section.headingBlockId, section.id);
      for (const id of section.blockIds) owner.set(id, section.id);
      walk(section.children);
    }
  };
  walk(sections);

  // Emitted in reading order so callers can iterate the map deterministically.
  const out = new Map<string, string>();
  for (const block of blocks) {
    const sectionId = owner.get(block.id);
    if (sectionId) out.set(block.id, sectionId);
  }
  return out;
}

/** Returns the breadcrumb path for a section id, outermost first. */
export function sectionPathFor(sections: DocumentSection[], sectionId: string): string[] {
  const walk = (list: DocumentSection[], trail: string[]): string[] | null => {
    for (const section of list) {
      const next = [...trail, section.title];
      if (section.id === sectionId) return next;
      const found = walk(section.children, next);
      if (found) return found;
    }
    return null;
  };
  return walk(sections, []) ?? [];
}

// ---------------------------------------------------------------------------
// ParsedDocument assembly
// ---------------------------------------------------------------------------

export interface DocumentDraft {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  format: DocumentFormat;
  text: string;
  blocks: DocumentBlock[];
  /** `characters` and `words` are derived from `text` and must not be supplied. */
  extracted: Omit<ExtractedFacts, 'characters' | 'words'>;
  assigned: AssignedMetadata;
  parser: { id: string; label: string; notes: string[] };
  diagnostics: Diagnostic[];
  startedAtMs: number;
  /** Used in order only when the blocks themselves yield no title. */
  titleFallbacks?: (Attributed<string> | undefined)[];
}

/** Lowercased extension including the dot (`.txt`), or `''` when there is none. */
export function fileExtension(fileName: string): string {
  const base = (fileName ?? '').toLowerCase().split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
}

/**
 * Strips parameters and case from a MIME type, so `Text/Plain; charset=utf-8`
 * matches `text/plain`. Browsers routinely send the parameterised form.
 */
export function normalizeMimeType(mimeType: string): string {
  return (mimeType ?? '').toLowerCase().split(';')[0].trim();
}

export function fileNameStem(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const stem = base.replace(/\.[A-Za-z0-9]{1,8}$/, '');
  return collapseWhitespace(stem.replace(/[_-]+/g, ' ')) || base;
}

export const countWords = (text: string): number => (text.match(/\S+/g) ?? []).length;

/** Runs structure inference and fills in every derived field of a ParsedDocument. */
export function buildParsedDocument(draft: DocumentDraft): ParsedDocument {
  const { sections, inferred, diagnostics } = inferStructure(draft.blocks, draft.text);

  if (!inferred.title) {
    const fallback = (draft.titleFallbacks ?? []).find(
      (t): t is Attributed<string> => typeof t?.value === 'string' && t.value.trim().length > 0,
    );
    if (fallback) inferred.title = { ...fallback, value: fallback.value.trim() };
  }

  const pagesSeen = draft.blocks.reduce((m, b) => Math.max(m, b.page ?? 0), 0);
  const characters = draft.text.length;
  const words = countWords(draft.text);

  // An empty parse is a normal outcome (an empty file, a scanned PDF, a DOCX of
  // images) and must be stated plainly rather than shown as a zero-length
  // document that silently retrieves nothing.
  const emptyDocument =
    draft.text.trim().length === 0
      ? [
          diagnostic(
            'parse.empty_document',
            'warn',
            'No text could be extracted from this file, so it will contribute nothing to retrieval.',
            'parse',
            { format: draft.format, sizeBytes: draft.sizeBytes, blocks: draft.blocks.length },
          ),
        ]
      : [];

  return {
    id: draft.id,
    name: draft.name,
    mimeType: draft.mimeType,
    sizeBytes: draft.sizeBytes,
    format: draft.format,
    text: draft.text,
    blocks: draft.blocks,
    sections,
    extracted: { ...draft.extracted, characters, words },
    inferred,
    // Copied: the caller supplied this object and may still hold a reference to it.
    assigned: {
      ...draft.assigned,
      ...(draft.assigned.custom ? { custom: { ...draft.assigned.custom } } : {}),
    },
    parser: draft.parser,
    diagnostics: [
      ...draft.diagnostics,
      ...emptyDocument,
      ...diagnostics,
      ...verifyBlockOffsets(draft.blocks, draft.text),
    ],
    stats: {
      characters,
      words,
      estimatedTokens: estimateTokens(draft.text),
      blocks: draft.blocks.length,
      sections: flattenSections(sections).length,
      pages: draft.extracted.pageCount ?? pagesSeen,
    },
    parsedAt: new Date().toISOString(),
    parseDurationMs: Math.max(0, Date.now() - draft.startedAtMs),
  };
}

/** Decodes file bytes as UTF-8, tolerating a BOM. */
export function decodeUtf8(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8').decode(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
