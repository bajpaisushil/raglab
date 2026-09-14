import type { DocumentParser, ParseInput, ParsedDocument } from '@/core/types';
import { inferred as attributeInferred } from '@/core/types';
import {
  analyzeHeadingLine,
  BlockBuilder,
  buildParsedDocument,
  decodeUtf8,
  fileExtension,
  fileNameStem,
  normalizeMimeType,
} from '@/core/document/structure';
import { clamp } from '@/core/util/stats';
import { documentId as newDocumentId } from '@/core/util/ids';
import { normalizeText } from '@/core/util/text';

export const TXT_EXTENSIONS = ['.txt', '.text', '.log'];
export const TXT_MIME_TYPES = ['text/plain'];

/**
 * Score below which a line is treated as prose. Plain text gives us nothing but
 * line shape, so the bar is deliberately low enough to catch typed headings
 * ("OVERVIEW", "2.1 Scope") while the resulting confidence stays honest.
 */
const HEADING_SCORE_FLOOR = 0.45;

/**
 * Inside a multi-line block a heading has no blank line beneath it, so only a
 * strong cue (ALL CAPS, numbering, a section keyword) is trusted. Without this
 * higher bar the first line of every wrapped paragraph becomes a heading.
 */
const INLINE_HEADING_FLOOR = 0.55;

const BULLET_LINE = /^\s*(?:[-*+•·]|\(?\d+[.)]|[a-z][.)])\s+\S/i;
const QUOTE_LINE = /^\s*>\s?/;
const INDENTED_LINE = /^(?: {4,}|\t)\S/;
const LIST_CONTINUATION = /^\s{2,}\S/;

/**
 * Maps a raw cue score into the 0.3–0.5 band. Plain text has no markup, so even
 * the strongest layout cue is only a guess and must never read as confident.
 */
const txtHeadingConfidence = (score: number): number =>
  clamp(0.3 + 0.2 * ((score - HEADING_SCORE_FLOOR) / (1 - HEADING_SCORE_FLOOR)), 0.3, 0.5);

function splitParagraphBlocks(text: string): string[] {
  return text
    .split(/\n[ \t]*\n/)
    .map((b) => b.replace(/\s+$/, ''))
    .filter((b) => b.trim().length > 0);
}

export const txtParser: DocumentParser = {
  id: 'txt',
  label: 'Plain text',

  supports(fileName: string, mimeType: string): boolean {
    return (
      TXT_EXTENSIONS.includes(fileExtension(fileName)) ||
      TXT_MIME_TYPES.includes(normalizeMimeType(mimeType))
    );
  },

  async parse(input: ParseInput): Promise<ParsedDocument> {
    const startedAtMs = Date.now();
    const text = normalizeText(decodeUtf8(input.bytes));
    const builder = new BlockBuilder('blk');
    const notes = [
      'Plain text carries no markup, so every heading here is inferred from line shape alone (length, capitalisation, numbering) and is capped at 0.5 confidence.',
      'Blocks are split on blank lines.',
      'Plain text has no page model, so blocks carry no page number and page-based filters will not work for this document.',
    ];

    for (const raw of splitParagraphBlocks(text)) {
      const lines = raw.split('\n').filter((l) => l.trim().length > 0);
      if (lines.length === 0) continue;

      // Whole-block shapes win over line-level analysis: a quoted or indented
      // run is never a heading, however short its first line is.
      if (lines.every((l) => QUOTE_LINE.test(l))) {
        builder.push({ type: 'quote', text: lines.join('\n'), confidence: 0.6, detector: 'txt-quote-marker' });
        continue;
      }
      if (BULLET_LINE.test(lines[0]) && lines.every((l) => BULLET_LINE.test(l) || LIST_CONTINUATION.test(l))) {
        builder.push({ type: 'list', text: lines.join('\n'), confidence: 0.65, detector: 'txt-list-marker' });
        continue;
      }
      if (lines.every((l) => INDENTED_LINE.test(l))) {
        builder.push({ type: 'code', text: lines.join('\n'), confidence: 0.45, detector: 'txt-indented-block' });
        continue;
      }

      if (lines.length === 1) {
        const cue = analyzeHeadingLine(lines[0], { followedByBlank: true });
        if (cue && cue.score >= HEADING_SCORE_FLOOR) {
          builder.push({
            type: 'heading',
            text: lines[0].trim(),
            level: cue.level,
            confidence: txtHeadingConfidence(cue.score),
            detector: `txt-line-heuristic:${cue.cue}`,
          });
        } else {
          builder.push({ type: 'paragraph', text: lines[0], confidence: 0.7, detector: 'txt-blank-line-block' });
        }
        continue;
      }

      // Headings typed directly above their paragraph (no blank line between)
      // are common in hand-written text files, so scan inside the block too.
      let buffer: string[] = [];
      const flush = () => {
        if (buffer.length === 0) return;
        builder.push({ type: 'paragraph', text: buffer.join('\n'), confidence: 0.7, detector: 'txt-blank-line-block' });
        buffer = [];
      };
      lines.forEach((line, idx) => {
        const next = lines[idx + 1];
        const cue = analyzeHeadingLine(line, {
          followedByProse: Boolean(next && next.trim().length > 40),
        });
        if (cue && cue.score >= INLINE_HEADING_FLOOR) {
          flush();
          builder.push({
            type: 'heading',
            text: line.trim(),
            level: cue.level,
            confidence: txtHeadingConfidence(cue.score),
            detector: `txt-line-heuristic:${cue.cue}`,
          });
          return;
        }
        buffer.push(line);
      });
      flush();
    }

    const body = builder.text;
    return buildParsedDocument({
      id: input.documentId ?? newDocumentId(),
      name: input.fileName,
      mimeType: input.mimeType || 'text/plain',
      sizeBytes: input.bytes.byteLength,
      format: 'txt',
      text: body,
      blocks: builder.blocks,
      extracted: { hasEmbeddedText: body.trim().length > 0 },
      assigned: input.assigned ?? {},
      parser: { id: 'txt', label: 'Plain text', notes },
      diagnostics: [],
      startedAtMs,
      titleFallbacks: [
        attributeInferred(fileNameStem(input.fileName), 0.35, 'filename-stem'),
      ],
    });
  },
};

export default txtParser;
