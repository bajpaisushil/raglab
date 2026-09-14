import type { Diagnostic, DocumentParser, ParseInput, ParsedDocument } from '@/core/types';
import { diagnostic, inferred as attributeInferred } from '@/core/types';
import {
  analyzeHeadingLine,
  BlockBuilder,
  buildParsedDocument,
  fileExtension,
  fileNameStem,
  normalizeMimeType,
} from '@/core/document/structure';
import { documentId as newDocumentId } from '@/core/util/ids';
import { clamp, median } from '@/core/util/stats';
import { collapseWhitespace, excerpt, normalizeText } from '@/core/util/text';

export const PDF_EXTENSIONS = ['.pdf'];
export const PDF_MIME_TYPES = ['application/pdf', 'application/x-pdf'];

/**
 * PDF text extraction loses every typographic signal a heading normally carries
 * (font size, weight, colour). Only the strongest surviving cues are accepted,
 * otherwise every wrapped line in a narrow column would be promoted.
 */
const HEADING_SCORE_FLOOR = 0.55;

/** Average characters per page below which a PDF is almost certainly scanned. */
const SCANNED_CHARS_PER_PAGE = 50;

/** Fraction of pages a line must repeat on, at the same slot, to be furniture. */
const RUNNING_LINE_SHARE = 0.6;

const NUMBERED_LINE = /^\s*(\d+)[.)]\s+\S/;

/**
 * Marks lines belonging to a run of two or more consecutively numbered lines
 * (1., 2., 3.). A single "1. Introduction" is almost always a heading; a
 * counting run is an ordered list and must not become a pile of headings.
 */
function findNumberedRuns(lines: string[]): Set<number> {
  const filled = lines.map((_, i) => i).filter((i) => lines[i].trim().length > 0);
  const run = new Set<number>();
  let a = 0;
  while (a < filled.length) {
    const first = NUMBERED_LINE.exec(lines[filled[a]]);
    if (!first) {
      a += 1;
      continue;
    }
    let b = a + 1;
    let expected = Number(first[1]) + 1;
    while (b < filled.length) {
      const next = NUMBERED_LINE.exec(lines[filled[b]]);
      if (!next || Number(next[1]) !== expected) break;
      expected += 1;
      b += 1;
    }
    if (b - a >= 2) for (let k = a; k < b; k += 1) run.add(filled[k]);
    a = Math.max(b, a + 1);
  }
  return run;
}

const pdfHeadingConfidence = (score: number): number =>
  clamp(0.4 + 0.25 * ((score - HEADING_SCORE_FLOOR) / (1 - HEADING_SCORE_FLOOR)), 0.4, 0.65);

const asString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = collapseWhitespace(value);
  return trimmed.length > 0 ? trimmed : undefined;
};

/** `D:20240115103000+01'00'` -> ISO 8601. Falls back to the raw string. */
function parsePdfDate(value: unknown): string | undefined {
  const raw = asString(value);
  if (!raw) return undefined;
  const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(raw);
  if (!m) return raw;
  const iso = `${m[1]}-${m[2] ?? '01'}-${m[3] ?? '01'}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}Z`;
  return Number.isNaN(Date.parse(iso)) ? raw : iso;
}

/**
 * Info-dictionary titles are frequently the authoring tool's leftover, not the
 * document's title. Those two shapes are common enough to be worth rejecting
 * rather than presenting as a title RAGLab believes in.
 */
const isJunkInfoTitle = (title: string): boolean =>
  /^microsoft word\s*-/i.test(title) ||
  /\.(?:docx?|pdf|tex|pages|rtf|odt)$/i.test(title) ||
  /^untitled$/i.test(title);

/** Digits are masked so "Page 3 of 12" and "Page 4 of 12" collapse to one key. */
const runningKey = (line: string): string =>
  collapseWhitespace(line).toLowerCase().replace(/\d+/g, '#');

/**
 * Finds lines that repeat at the same relative position on most pages. Those are
 * running headers/footers: real content almost never lands on the same slot of
 * two-thirds of the pages.
 */
function findRunningLines(pageLines: string[][]): {
  removals: Map<number, Set<number>>;
  removedSamples: string[];
} {
  const removals = new Map<number, Set<number>>();
  const removedSamples: string[] = [];
  // With fewer than three pages "appears on >60% of pages" is not a signal.
  if (pageLines.length < 3) return { removals, removedSamples };

  const candidates: { page: number; lineIndex: number; slot: string; key: string }[] = [];
  pageLines.forEach((lines, page) => {
    const filled = lines
      .map((text, lineIndex) => ({ text, lineIndex }))
      .filter((l) => l.text.trim().length > 0);
    if (filled.length < 4) return;
    // The head/foot windows have to stay a minority of the page. With a fixed
    // three-line window a six-line page is *entirely* header and footer, and any
    // body text that legitimately repeats across pages (a form, a recurring
    // clause, a table of the same fields) is deleted as furniture. One line per
    // four is the most a page shape can justify.
    const window = clamp(Math.floor(filled.length / 4), 1, 3);
    // A short page's head and foot windows can still overlap; first claim wins
    // so one line is never counted twice.
    const taken = new Set<number>();
    const take = (entry: { text: string; lineIndex: number } | undefined, slot: string) => {
      if (!entry || entry.text.length > 100 || taken.has(entry.lineIndex)) return;
      taken.add(entry.lineIndex);
      candidates.push({ page, lineIndex: entry.lineIndex, slot, key: runningKey(entry.text) });
    };
    for (let i = 0; i < window; i += 1) take(filled[i], `h${i}`);
    for (let i = 0; i < window; i += 1) take(filled[filled.length - 1 - i], `f${i}`);
  });

  const counts = new Map<string, Set<number>>();
  for (const c of candidates) {
    const id = `${c.slot}|${c.key}`;
    const pages = counts.get(id) ?? new Set<number>();
    pages.add(c.page);
    counts.set(id, pages);
  }

  const running = new Set<string>();
  counts.forEach((pages, id) => {
    if (pages.size / pageLines.length > RUNNING_LINE_SHARE) running.add(id);
  });
  if (running.size === 0) return { removals, removedSamples };

  const seenSample = new Set<string>();
  for (const c of candidates) {
    const id = `${c.slot}|${c.key}`;
    if (!running.has(id)) continue;
    const set = removals.get(c.page) ?? new Set<number>();
    set.add(c.lineIndex);
    removals.set(c.page, set);
    if (!seenSample.has(id) && removedSamples.length < 5) {
      seenSample.add(id);
      removedSamples.push(excerpt(pageLines[c.page][c.lineIndex], 60));
    }
  }
  return { removals, removedSamples };
}

export const pdfParser: DocumentParser = {
  id: 'pdf',
  label: 'PDF (unpdf / pdf.js text layer)',

  supports(fileName: string, mimeType: string): boolean {
    return (
      PDF_EXTENSIONS.includes(fileExtension(fileName)) ||
      PDF_MIME_TYPES.includes(normalizeMimeType(mimeType))
    );
  },

  async parse(input: ParseInput): Promise<ParsedDocument> {
    const startedAtMs = Date.now();
    // Imported lazily so pdf.js never reaches the browser bundle.
    const { extractText, getDocumentProxy, getMeta } = await import('unpdf');

    const diagnostics: Diagnostic[] = [];
    const notes: string[] = [
      'Text comes from the PDF text layer; RAGLab does not perform OCR.',
      'Headings are guessed from line layout (length, numbering, capitalisation) because the text layer carries no font information — treat them as hints, not facts.',
    ];

    // pdf.js may detach the backing buffer, so it never sees the caller's copy.
    let proxy: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;
    let info: Record<string, unknown> = {};
    try {
      proxy = await getDocumentProxy(input.bytes.slice());
      const meta = await getMeta(proxy);
      info = (meta.info ?? {}) as Record<string, unknown>;
    } catch {
      // Encrypted, malformed or unusual PDFs routinely fail here while their
      // text layer still extracts fine, so this is never fatal.
      notes.push('The PDF information dictionary could not be read; title, author and dates are unavailable.');
    }

    let extraction: { totalPages: number; text: string[] };
    try {
      extraction = await extractText(proxy ?? input.bytes.slice(), { mergePages: false });
    } catch (err) {
      // pdf.js messages are short and structural ("Invalid PDF structure"); the
      // excerpt cap keeps any longer message from carrying file content along.
      throw new Error(
        `The PDF text layer could not be read (${excerpt(
          err instanceof Error ? err.message : String(err),
          120,
        )}). The file may be encrypted, truncated, or not a PDF at all.`,
      );
    }
    const pages = (extraction.text ?? []).map((p) => normalizeText(p ?? ''));
    const pageCount = extraction.totalPages || pages.length;

    const totalChars = pages.reduce((n, p) => n + p.trim().length, 0);
    const hasEmbeddedText = pageCount > 0 && totalChars / pageCount >= SCANNED_CHARS_PER_PAGE;
    if (!hasEmbeddedText) {
      diagnostics.push(
        diagnostic(
          'pdf.no_embedded_text',
          'warn',
          `This PDF appears to be scanned or image-only (about ${Math.round(totalChars / Math.max(1, pageCount))} characters of text per page). RAGLab does not perform OCR, so little or nothing can be retrieved from it.`,
          'parse',
          { pages: pageCount, charactersPerPage: Math.round(totalChars / Math.max(1, pageCount)) },
        ),
      );
      notes.push('Little or no embedded text was found — this file needs OCR before it can be used for retrieval.');
    }

    const pageLines = pages.map((p) => p.split('\n').map((l) => l.trimEnd()));
    const { removals, removedSamples } = findRunningLines(pageLines);
    const removedCount = Array.from(removals.values()).reduce((n, set) => n + set.size, 0);
    if (removedCount > 0) {
      // The note states what was done; the removed text itself stays in the
      // diagnostic detail, capped by excerpt(), because it is document content.
      notes.push(
        `${removedCount} line(s) that repeated at the same position on more than ${Math.round(RUNNING_LINE_SHARE * 100)}% of pages were treated as running headers/footers and removed from the text. This is a heuristic: a line that genuinely repeats on most pages is removed with it.`,
      );
      diagnostics.push(
        diagnostic(
          'pdf.running_lines_removed',
          'info',
          `${removedCount} repeated header/footer line(s) were removed from the extracted text.`,
          'parse',
          { removed: removedCount, pages: pageCount, examples: removedSamples },
        ),
      );
    }

    const builder = new BlockBuilder('blk');
    pageLines.forEach((lines, pageIndex) => {
      const page = pageIndex + 1;
      const drop = removals.get(pageIndex);
      const kept = lines.map((l, idx) => (drop?.has(idx) ? '' : l));
      const lengths = kept.filter((l) => l.trim().length > 0).map((l) => l.trim().length);
      const typicalLength = median(lengths);

      const numberedRun = findNumberedRuns(kept);

      // Backward pass so the "is the next line prose?" cue stays linear.
      const nextProse: boolean[] = new Array<boolean>(kept.length).fill(false);
      let upcoming = false;
      for (let idx = kept.length - 1; idx >= 0; idx -= 1) {
        nextProse[idx] = upcoming;
        const trimmed = kept[idx].trim();
        if (trimmed.length > 0) upcoming = trimmed.length > 60;
      }

      let buffer: string[] = [];
      const flush = () => {
        if (buffer.length === 0) return;
        builder.push({
          type: 'paragraph',
          text: buffer.join('\n'),
          page,
          confidence: 0.6,
          detector: 'pdf-line-grouping',
        });
        buffer = [];
      };

      kept.forEach((line, idx) => {
        if (!line.trim()) {
          flush();
          return;
        }
        if (numberedRun.has(idx)) {
          buffer.push(line);
          return;
        }
        const cue = analyzeHeadingLine(line, {
          followedByBlank: idx + 1 >= kept.length || kept[idx + 1].trim().length === 0,
          followedByProse: nextProse[idx],
        });
        if (cue) {
          // A line noticeably shorter than the page's typical line is a genuine
          // layout cue that survives text extraction.
          const shortForPage = typicalLength > 0 && line.trim().length < typicalLength * 0.6;
          const score = clamp(cue.score + (shortForPage ? 0.05 : 0), 0, 1);
          if (score >= HEADING_SCORE_FLOOR) {
            flush();
            builder.push({
              type: 'heading',
              text: line.trim(),
              level: cue.level,
              page,
              confidence: pdfHeadingConfidence(score),
              detector: `pdf-line-heuristic:${cue.cue}`,
            });
            return;
          }
        }
        buffer.push(line);
      });
      flush();
    });

    notes.push('Blocks never span a page boundary, so every block carries an exact page number; a paragraph split across pages becomes two blocks.');

    const infoTitle = asString(info.Title);
    const usableInfoTitle = infoTitle && !isJunkInfoTitle(infoTitle) ? infoTitle : undefined;
    const body = builder.text;

    return buildParsedDocument({
      id: input.documentId ?? newDocumentId(),
      name: input.fileName,
      mimeType: input.mimeType || 'application/pdf',
      sizeBytes: input.bytes.byteLength,
      format: 'pdf',
      text: body,
      blocks: builder.blocks,
      extracted: {
        pageCount,
        hasEmbeddedText,
        ...(infoTitle ? { fileTitle: infoTitle } : {}),
        ...(asString(info.Author) ? { author: asString(info.Author) } : {}),
        ...(asString(info.Producer) ? { producer: asString(info.Producer) } : {}),
        ...(parsePdfDate(info.CreationDate) ? { creationDate: parsePdfDate(info.CreationDate) } : {}),
      },
      assigned: input.assigned ?? {},
      parser: { id: 'pdf', label: 'PDF (unpdf / pdf.js text layer)', notes },
      diagnostics,
      startedAtMs,
      titleFallbacks: [
        // Not `extracted`: the field is read from the file, but whether it is the
        // document's actual title is exactly what we cannot verify.
        usableInfoTitle ? attributeInferred(usableInfoTitle, 0.7, 'pdf-info-dict-title') : undefined,
        attributeInferred(fileNameStem(input.fileName), 0.35, 'filename-stem'),
      ],
    });
  },
};

export default pdfParser;
