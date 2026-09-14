import type { DocumentParser, ParseInput, ParsedDocument } from '@/core/types';
import { extracted as attributeExtracted, inferred as attributeInferred } from '@/core/types';
import {
  BlockBuilder,
  buildParsedDocument,
  decodeUtf8,
  fileExtension,
  fileNameStem,
  normalizeMimeType,
} from '@/core/document/structure';
import { documentId as newDocumentId } from '@/core/util/ids';
import { collapseWhitespace, normalizeText } from '@/core/util/text';

export const MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mdown', '.mkd'];
export const MARKDOWN_MIME_TYPES = ['text/markdown', 'text/x-markdown'];

const ATX = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)\s*$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const LIST_ITEM = /^( {0,3})(?:[-*+]|\d{1,9}[.)])(?:\s+|$)/;
const QUOTE = /^ {0,3}>/;
const CONTINUATION = /^ {2,}\S/;

const isTableDelimiter = (line: string): boolean =>
  /^[\s|:-]+$/.test(line) && line.includes('-') && line.includes('|');

interface FrontMatter {
  body: string;
  fileTitle?: string;
  author?: string;
  found: boolean;
}

/**
 * Reads the leading `---` block as flat `key: value` pairs. Nested YAML is
 * skipped rather than guessed at — RAGLab only needs title/author here, and a
 * hand-rolled partial YAML parser that silently mis-reads structures would be
 * worse than not reading them.
 */
function parseFrontMatter(text: string): FrontMatter {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return { body: text, found: false };

  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      close = i;
      break;
    }
  }
  if (close === -1) return { body: text, found: false };

  const scalar = (raw: string): string => {
    let v = raw.trim();
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(',').map((p) => p.trim()).join(', ');
    return v.replace(/^['"]|['"]$/g, '').trim();
  };

  const fields = new Map<string, string>();
  let recognised = 0;
  let unrecognised = 0;
  for (let i = 1; i < close; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue; // blank line or YAML comment
    const m = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (m) {
      recognised += 1;
      const value = scalar(m[2]);
      if (value) fields.set(m[1].toLowerCase(), value);
      continue;
    }
    // Sequence items and indented continuations belong to the key above them.
    if (/^\s*-\s+\S/.test(line) || /^\s+\S/.test(line)) {
      recognised += 1;
      continue;
    }
    unrecognised += 1;
  }

  // `---` is also a thematic break, so `---\nIntro\n---\nBody` is an ordinary
  // document, not front matter. Only claim the block when every line in it
  // actually parses as YAML; otherwise the enclosed text is body content and
  // dropping it would silently lose part of the document.
  if (recognised === 0 || unrecognised > 0) return { body: text, found: false };

  const out: FrontMatter = { body: lines.slice(close + 1).join('\n'), found: true };
  const title = fields.get('title');
  const author = fields.get('author') ?? fields.get('authors');
  if (title) out.fileTitle = title;
  if (author) out.author = author;
  return out;
}

function stripQuoteMarkers(lines: string[]): string {
  return lines.map((l) => l.replace(/^ {0,3}> ?/, '')).join('\n');
}

export const markdownParser: DocumentParser = {
  id: 'markdown',
  label: 'Markdown',

  supports(fileName: string, mimeType: string): boolean {
    return (
      MARKDOWN_EXTENSIONS.includes(fileExtension(fileName)) ||
      MARKDOWN_MIME_TYPES.includes(normalizeMimeType(mimeType))
    );
  },

  async parse(input: ParseInput): Promise<ParsedDocument> {
    const startedAtMs = Date.now();
    const source = normalizeText(decodeUtf8(input.bytes));
    const front = parseFrontMatter(source);
    const lines = front.body.split('\n');
    const builder = new BlockBuilder('blk');
    const notes: string[] = [
      'Markdown headings, fences, lists, quotes and pipe tables come from explicit markup, so block types are near-certain rather than guessed.',
      'Markdown has no page model, so blocks carry no page number and page-based filters will not work for this document.',
    ];
    if (front.found) {
      notes.push('YAML front matter was read for title/author and excluded from the document body.');
    }

    let i = 0;
    let sawSetext = false;

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }

      // --- fenced code ----------------------------------------------------
      const fence = FENCE_OPEN.exec(line);
      if (fence) {
        const marker = fence[1][0];
        const width = fence[1].length;
        let end = i + 1;
        while (end < lines.length) {
          const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[end]);
          if (closing && closing[1][0] === marker && closing[1].length >= width) break;
          end += 1;
        }
        // An unterminated fence runs to end-of-file, which is also how
        // CommonMark resolves it.
        const slice = lines.slice(i, Math.min(end + 1, lines.length));
        builder.push({
          type: 'code',
          text: slice.join('\n'),
          confidence: 0.95,
          detector: 'markdown-fenced-code',
        });
        i = end + 1;
        continue;
      }

      // --- ATX heading ----------------------------------------------------
      const atx = ATX.exec(line);
      if (atx) {
        const title = (atx[2] ?? '').replace(/\s+#+\s*$/, '').trim();
        if (title) {
          builder.push({
            type: 'heading',
            text: title,
            level: atx[1].length,
            confidence: 0.95,
            detector: 'markdown-atx-heading',
          });
        }
        i += 1;
        continue;
      }

      // Thematic breaks and orphaned Setext underlines carry no content. A real
      // Setext underline is consumed by the paragraph branch below, so anything
      // reaching here is decoration. Checked before lists so `---` is not a bullet.
      if (THEMATIC_BREAK.test(line) || SETEXT_UNDERLINE.test(line)) {
        i += 1;
        continue;
      }

      // --- blockquote -----------------------------------------------------
      if (QUOTE.test(line)) {
        let end = i + 1;
        while (end < lines.length) {
          const next = lines[end];
          if (!next.trim()) break;
          // Lazy continuation lines belong to the quote, but real block starts
          // do not.
          if (!QUOTE.test(next) && (ATX.test(next) || FENCE_OPEN.test(next) || LIST_ITEM.test(next) || THEMATIC_BREAK.test(next))) break;
          end += 1;
        }
        builder.push({
          type: 'quote',
          text: stripQuoteMarkers(lines.slice(i, end)),
          confidence: 0.9,
          detector: 'markdown-blockquote',
        });
        i = end;
        continue;
      }

      // --- pipe table -----------------------------------------------------
      if (line.includes('|') && i + 1 < lines.length && isTableDelimiter(lines[i + 1])) {
        let end = i + 2;
        while (end < lines.length && lines[end].trim() && lines[end].includes('|')) end += 1;
        builder.push({
          type: 'table',
          text: lines.slice(i, end).join('\n'),
          confidence: 0.9,
          detector: 'markdown-pipe-table',
        });
        i = end;
        continue;
      }

      // --- list (consecutive items collapse into one block) ---------------
      if (LIST_ITEM.test(line)) {
        let cursor = i;
        let end = i + 1;
        while (cursor < lines.length) {
          const current = lines[cursor];
          if (current.trim()) {
            if (cursor > i && !LIST_ITEM.test(current) && !CONTINUATION.test(current)) break;
            end = cursor + 1;
            cursor += 1;
            continue;
          }
          // A blank line only stays inside the list if the list resumes after it.
          let next = cursor + 1;
          while (next < lines.length && !lines[next].trim()) next += 1;
          if (next < lines.length && (LIST_ITEM.test(lines[next]) || CONTINUATION.test(lines[next]))) {
            cursor = next;
            continue;
          }
          break;
        }
        builder.push({
          type: 'list',
          text: lines.slice(i, end).join('\n'),
          confidence: 0.9,
          detector: 'markdown-list',
        });
        i = end;
        continue;
      }

      // --- paragraph, possibly closed by a Setext underline ---------------
      const paragraph: string[] = [line];
      let cursor = i + 1;
      let setext: string | null = null;
      while (cursor < lines.length) {
        const next = lines[cursor];
        if (!next.trim()) break;
        if (SETEXT_UNDERLINE.test(next)) {
          setext = next.trim()[0];
          cursor += 1;
          break;
        }
        if (ATX.test(next) || FENCE_OPEN.test(next) || QUOTE.test(next) || LIST_ITEM.test(next)) break;
        paragraph.push(next);
        cursor += 1;
      }

      if (setext) {
        sawSetext = true;
        builder.push({
          type: 'heading',
          text: collapseWhitespace(paragraph.join(' ')),
          level: setext === '=' ? 1 : 2,
          confidence: 0.95,
          detector: 'markdown-setext-heading',
        });
      } else {
        builder.push({
          type: 'paragraph',
          text: paragraph.join('\n'),
          confidence: 0.85,
          detector: 'markdown-paragraph',
        });
      }
      i = cursor;
    }

    const blocks = builder.blocks;
    // A leading level-1 heading is the conventional Markdown document title, but
    // that is a convention about *placement*, not something the markup states —
    // `#` only ever means "heading level 1". The promotion therefore carries its
    // own, lower confidence instead of inheriting the heading's 0.95. When front
    // matter already declares a title the heading is left as a heading and the
    // declared value is offered to `buildParsedDocument` as a title fallback.
    if (!front.fileTitle && blocks.length > 0 && blocks[0].type === 'heading' && blocks[0].level === 1) {
      blocks[0].type = 'title';
      blocks[0].provenance = {
        kind: 'inferred',
        confidence: 0.8,
        detector: 'markdown-leading-h1-as-title',
      };
    }
    if (sawSetext) notes.push('Setext (underlined) headings were detected and mapped to levels 1 and 2.');

    const body = builder.text;
    return buildParsedDocument({
      id: input.documentId ?? newDocumentId(),
      name: input.fileName,
      mimeType: input.mimeType || 'text/markdown',
      sizeBytes: input.bytes.byteLength,
      format: 'md',
      text: body,
      blocks,
      extracted: {
        hasEmbeddedText: body.trim().length > 0,
        ...(front.fileTitle ? { fileTitle: front.fileTitle } : {}),
        ...(front.author ? { author: front.author } : {}),
      },
      assigned: input.assigned ?? {},
      parser: { id: 'markdown', label: 'Markdown', notes },
      diagnostics: [],
      startedAtMs,
      titleFallbacks: [
        front.fileTitle ? attributeExtracted(front.fileTitle, 'markdown-front-matter') : undefined,
        attributeInferred(fileNameStem(input.fileName), 0.35, 'filename-stem'),
      ],
    });
  },
};

export default markdownParser;
