import type { Diagnostic, DocumentSection } from '@/core/types';
import { diagnostic, DEFAULT_CHUNKING } from '@/core/types';
import type { ChunkPlan, ChunkPlanner, SizeBudget } from './fixed';
import { planRecursiveRange, planRecursiveChunks } from './recursive';

/** Breadcrumb separator used for the heading line prepended to a chunk body. */
export const BREADCRUMB_SEPARATOR = ' > ';

/**
 * Even a very deep breadcrumb must leave room for actual content, otherwise a
 * nested section would be chopped into heading-dominated fragments.
 */
const MIN_CONTENT_BUDGET = 40;

interface Segment {
  start: number;
  end: number;
  sectionId?: string;
  parentId?: string;
  /** Breadcrumb, outermost first. Empty for text outside every section. */
  path: string[];
  title?: string;
}

/** Children of a section, tolerating a parser that omitted the array entirely. */
const childrenOf = (section: DocumentSection): DocumentSection[] =>
  Array.isArray(section.children) ? section.children : [];

export function flattenSections(sections: DocumentSection[], out: DocumentSection[] = []): DocumentSection[] {
  if (!Array.isArray(sections)) return out;
  for (const section of sections) {
    if (!section) continue;
    out.push(section);
    const children = childrenOf(section);
    if (children.length > 0) flattenSections(children, out);
  }
  return out;
}

/**
 * A chunk is only attributed to a section that accounts for a real share of it.
 * Without this floor a chunk that happens to reach ten characters into the next
 * section would be labelled with that section's heading, which is exactly the
 * kind of confidently-wrong metadata RAGLab exists to expose.
 */
const MIN_SECTION_COVERAGE = 1 / 3;

/** The section a span belongs to: most overlap wins, deepest section breaks ties. */
export function sectionForSpan(flat: DocumentSection[], start: number, end: number): DocumentSection | undefined {
  let best: DocumentSection | undefined;
  let bestOverlap = 0;
  for (const section of flat) {
    const overlap = Math.min(end, section.charEnd) - Math.max(start, section.charStart);
    if (overlap <= 0) continue;
    const deeper = best !== undefined && overlap === bestOverlap && section.level > best.level;
    if (overlap > bestOverlap || deeper) {
      best = section;
      bestOverlap = overlap;
    }
  }
  const span = Math.max(1, end - start);
  return bestOverlap / span >= MIN_SECTION_COVERAGE ? best : undefined;
}

const pathOf = (section: DocumentSection): string[] => {
  const path = Array.isArray(section.path) ? section.path.filter((p) => typeof p === 'string' && p.length > 0) : [];
  if (path.length > 0) return path;
  return typeof section.title === 'string' && section.title.length > 0 ? [section.title] : [];
};

/** Collect each section's *own* text, i.e. its span minus the spans of its children. */
function collectOwnSegments(sections: DocumentSection[], textLength: number, acc: Segment[]): void {
  // A section whose offsets are not real numbers contributes no segment at all;
  // `normalizeSegments` then covers that text as unsectioned rather than letting
  // a NaN range swallow the document.
  const clamp = (x: number): number => (Number.isFinite(x) ? Math.max(0, Math.min(textLength, x)) : 0);
  for (const section of [...sections].sort((a, b) => clamp(a.charStart) - clamp(b.charStart))) {
    const start = clamp(section.charStart);
    const end = clamp(section.charEnd);
    const own: Omit<Segment, 'start' | 'end'> = {
      sectionId: section.id,
      parentId: section.parentId,
      path: pathOf(section),
      title: section.title,
    };
    const children = [...childrenOf(section)].sort((a, b) => clamp(a.charStart) - clamp(b.charStart));
    let cursor = start;
    for (const child of children) {
      const childStart = clamp(child.charStart);
      if (childStart > cursor && cursor < end) acc.push({ start: cursor, end: Math.min(childStart, end), ...own });
      cursor = Math.max(cursor, clamp(child.charEnd));
    }
    if (cursor < end) acc.push({ start: cursor, end, ...own });
    if (children.length > 0) collectOwnSegments(children, textLength, acc);
  }
}

/**
 * Order the segments, remove overlaps caused by imprecise inferred section
 * ranges, and fill every gap with an unsectioned segment so no source character
 * is dropped.
 */
function normalizeSegments(segments: Segment[], textLength: number): Segment[] {
  const sorted = [...segments].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Segment[] = [];
  let cursor = 0;
  for (const seg of sorted) {
    const start = Math.max(seg.start, cursor);
    if (seg.end <= start) continue;
    if (start > cursor) out.push({ start: cursor, end: start, path: [] });
    out.push({ ...seg, start, end: seg.end });
    cursor = seg.end;
  }
  if (cursor < textLength) out.push({ start: cursor, end: textLength, path: [] });
  return out;
}

/**
 * Merge a short section into the sibling that follows it. Only siblings — a
 * merge across parents would put unrelated material in one chunk, which is the
 * exact failure this strategy exists to avoid.
 */
function mergeShortSiblings(
  segments: Segment[],
  budget: SizeBudget,
  byId: Map<string, DocumentSection>,
): { segments: Segment[]; merges: number } {
  const out: Segment[] = [];
  let merges = 0;
  for (const seg of segments) {
    const prev = out[out.length - 1];
    const eitherIsShort =
      prev !== undefined && (prev.end - prev.start < budget.minChars || seg.end - seg.start < budget.minChars);
    const siblings =
      prev !== undefined &&
      prev.sectionId !== undefined &&
      seg.sectionId !== undefined &&
      prev.sectionId !== seg.sectionId &&
      prev.parentId === seg.parentId;
    const contiguous = prev !== undefined && prev.end === seg.start;
    const fits = prev !== undefined && seg.end - prev.start <= budget.chunkChars;

    if (prev && eitherIsShort && siblings && contiguous && fits) {
      const parent = seg.parentId ? byId.get(seg.parentId) : undefined;
      prev.end = seg.end;
      // Attribute the merged text to the shared parent when there is one; for
      // two top-level siblings the first section's id is the closest honest answer.
      if (parent) {
        prev.sectionId = parent.id;
        prev.parentId = parent.parentId;
        prev.path = pathOf(parent);
        prev.title = parent.title;
      }
      merges += 1;
      continue;
    }
    out.push({ ...seg });
  }
  return { segments: out, merges };
}

/** Leading markup a heading line carries in the source: `##`, `>`, `1.`, bullets. */
const HEADING_MARKUP = /^(?:[#>*+\-=_~\s]+|\d+[.)]\s*)+/;

const normalizeHeading = (value: string): string => value.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * True when the chunk body already starts with its own section title. The
 * comparison ignores the markup the source used for the heading (`## Expenses`
 * is the same heading as `Expenses`), otherwise the breadcrumb would print the
 * title a second line above the identical heading.
 */
function opensWithTitle(text: string, plan: ChunkPlan, title: string): boolean {
  const wanted = normalizeHeading(title);
  if (wanted.length === 0) return false;
  // Slack for the stripped markup and for whitespace that collapses away.
  const window = text.slice(plan.charStart, Math.min(plan.charEnd, plan.charStart + title.length + 24));
  return normalizeHeading(window.replace(HEADING_MARKUP, '')).startsWith(wanted);
}

function headingPrefixFor(text: string, plan: ChunkPlan, path: string[], title: string | undefined): string | undefined {
  if (path.length === 0) return undefined;
  // If the chunk body already opens with the heading line, prepending the same
  // title again would just waste context, so only the ancestor path is added.
  if (title && opensWithTitle(text, plan, title)) {
    const ancestors = path[path.length - 1] === title ? path.slice(0, -1) : path;
    return ancestors.length > 0 ? ancestors.join(BREADCRUMB_SEPARATOR) : undefined;
  }
  return path.join(BREADCRUMB_SEPARATOR);
}

export const planStructureChunks: ChunkPlanner = (doc, config, budget) => {
  const diagnostics: Diagnostic[] = [];
  const text = doc.text;
  const configured = Array.isArray(config.separators) ? config.separators.filter((s) => typeof s === 'string') : [];
  const separators = configured.length > 0 ? configured : DEFAULT_CHUNKING.separators;
  const flat = flattenSections(doc.sections);

  if (text.length === 0) return { plans: [], diagnostics };

  if (flat.length === 0) {
    const fallback = planRecursiveChunks(doc, config, budget);
    diagnostics.push(
      diagnostic(
        'chunk.no_sections',
        'warn',
        'No sections were inferred for this document, so structure-aware chunking fell back to recursive splitting.',
        'chunk',
        { strategy: 'structure', fallback: 'recursive', documentId: doc.id },
      ),
    );
    return { plans: fallback.plans, diagnostics: [...diagnostics, ...fallback.diagnostics] };
  }

  const byId = new Map(flat.map((s) => [s.id, s]));

  // Section boundaries are advisory: chunks may cross them, and each chunk is
  // attributed to whichever section it overlaps most.
  if (!config.respectSectionBoundaries) {
    const plans = planRecursiveRange(text, 0, text.length, {
      separators,
      chunkChars: budget.chunkChars,
      overlapChars: budget.overlapChars,
      snapWords: config.stripWhitespace,
    });
    let crossing = 0;
    for (const plan of plans) {
      const section = sectionForSpan(flat, plan.charStart, plan.charEnd);
      if (!section) continue;
      plan.sectionId = section.id;
      if (section.charStart > plan.charStart || section.charEnd < plan.charEnd) crossing += 1;
      if (config.keepHeadingWithBody) {
        plan.headingPrefix = headingPrefixFor(text, plan, pathOf(section), section.title);
      }
    }
    if (crossing > 0) {
      diagnostics.push(
        diagnostic(
          'chunk.section_boundary_crossed',
          'info',
          `${crossing} chunk(s) span more than one section because respectSectionBoundaries is off; each is attributed to the section it overlaps most.`,
          'chunk',
          { strategy: 'structure', crossing, chunks: plans.length },
        ),
      );
    }
    return { plans, diagnostics };
  }

  const own: Segment[] = [];
  collectOwnSegments(doc.sections, text.length, own);
  const covered = normalizeSegments(own, text.length);
  const { segments, merges } = mergeShortSiblings(covered, budget, byId);

  const plans: ChunkPlan[] = [];
  let unsectionedChars = 0;
  for (const seg of segments) {
    if (!text.slice(seg.start, seg.end).trim()) continue;
    if (seg.sectionId === undefined) unsectionedChars += seg.end - seg.start;

    const breadcrumb = config.keepHeadingWithBody && seg.path.length > 0 ? seg.path.join(BREADCRUMB_SEPARATOR) : '';
    // The heading line is part of the emitted chunk, so it has to come out of
    // the same size budget as the body.
    const allowance = breadcrumb ? breadcrumb.length + 2 : 0;
    const contentBudget = Math.max(MIN_CONTENT_BUDGET, budget.chunkChars - allowance);

    const segPlans =
      seg.end - seg.start <= contentBudget
        ? [{ charStart: seg.start, charEnd: seg.end }]
        : planRecursiveRange(text, seg.start, seg.end, {
            separators,
            chunkChars: contentBudget,
            overlapChars: budget.overlapChars,
            snapWords: config.stripWhitespace,
          });

    for (const plan of segPlans) {
      plan.sectionId = seg.sectionId;
      if (config.keepHeadingWithBody) plan.headingPrefix = headingPrefixFor(text, plan, seg.path, seg.title);
      plans.push(plan);
    }
  }

  if (merges > 0) {
    diagnostics.push(
      diagnostic(
        'chunk.sections_merged',
        'info',
        `${merges} short section(s) were merged with an adjacent sibling to stay above the minimum chunk size.`,
        'chunk',
        { strategy: 'structure', merges, minChars: budget.minChars },
      ),
    );
  }
  if (unsectionedChars > 0) {
    diagnostics.push(
      diagnostic(
        'chunk.unsectioned_text',
        'info',
        `${unsectionedChars} character(s) fall outside every inferred section and were chunked without a section id.`,
        'chunk',
        { strategy: 'structure', unsectionedChars, documentCharacters: text.length },
      ),
    );
  }

  return { plans, diagnostics };
};
