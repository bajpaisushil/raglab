import type { Diagnostic, DocumentParser, ParseInput, ParsedDocument } from '@/core/types';
import { diagnostic, inferred as attributeInferred } from '@/core/types';
import {
  BlockBuilder,
  buildParsedDocument,
  fileExtension,
  fileNameStem,
  normalizeMimeType,
} from '@/core/document/structure';
import { documentId as newDocumentId } from '@/core/util/ids';
import { collapseWhitespace, excerpt } from '@/core/util/text';

export const DOCX_EXTENSIONS = ['.docx'];
export const DOCX_MIME_TYPES = [
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

/**
 * Word's Title/Subtitle styles have no default mapping in mammoth, and quote
 * styles otherwise collapse into ordinary paragraphs. Shapes copied from
 * mammoth's own default map so the syntax stays valid.
 */
const STYLE_MAP = [
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Subtitle'] => h2:fresh",
  "p[style-name='Quote'] => blockquote > p:fresh",
  "p[style-name='Intense Quote'] => blockquote > p:fresh",
];

interface MammothMessage {
  type: string;
  message: string;
}

interface MammothResult {
  value: string;
  messages: MammothMessage[];
}

interface MammothLike {
  convertToHtml(
    input: { buffer?: Uint8Array; arrayBuffer?: ArrayBuffer },
    options?: { styleMap?: string[] },
  ): Promise<MammothResult>;
}

// ---------------------------------------------------------------------------
// Minimal tolerant HTML reader
// ---------------------------------------------------------------------------
// DOMParser is browser-only and RAGLab must parse DOCX inside a route handler,
// so mammoth's HTML is walked with a hand-rolled tokenizer instead of pulling in
// a parser dependency. It only needs to survive mammoth's own output, which is
// well-formed, but it degrades gracefully on stray or unclosed tags.

type HtmlToken =
  | { kind: 'text'; text: string }
  | { kind: 'open'; tag: string; selfClosing: boolean }
  | { kind: 'close'; tag: string };

const VOID_TAGS = new Set(['br', 'img', 'hr', 'input', 'meta', 'link', 'col', 'area', 'base', 'embed', 'source', 'wbr']);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

function tokenizeHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      tokens.push({ kind: 'text', text: decodeEntities(html.slice(i)) });
      break;
    }
    if (lt > i) tokens.push({ kind: 'text', text: decodeEntities(html.slice(i, lt)) });

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt + 2);
      i = end === -1 ? html.length : end + 1;
      continue;
    }

    // A `<` that cannot start a tag is literal text ("3 < 4"). Emitting just the
    // bracket and resuming keeps the rest of the line — and any real tag later
    // on it — intact, which scanning ahead to the next `>` would not.
    const after = html[lt + 1] ?? '';
    if (!/[A-Za-z/!?]/.test(after)) {
      tokens.push({ kind: 'text', text: '<' });
      i = lt + 1;
      continue;
    }

    // Walk to the closing `>` while respecting quoted attribute values.
    let j = lt + 1;
    let quote: string | null = null;
    while (j < html.length) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j += 1;
    }
    if (j >= html.length) {
      // Unterminated tag: treat the remainder as text rather than dropping it.
      tokens.push({ kind: 'text', text: decodeEntities(html.slice(lt)) });
      break;
    }

    const raw = html.slice(lt + 1, j);
    const close = /^\/\s*([A-Za-z][A-Za-z0-9-]*)/.exec(raw);
    const open = raw.startsWith('/') ? null : /^([A-Za-z][A-Za-z0-9-]*)/.exec(raw);
    if (close) {
      tokens.push({ kind: 'close', tag: close[1].toLowerCase() });
    } else if (open) {
      const tag = open[1].toLowerCase();
      tokens.push({ kind: 'open', tag, selfClosing: raw.trimEnd().endsWith('/') || VOID_TAGS.has(tag) });
    } else {
      // Not a tag at all ("3 < 4", a stray bracket). Keep it as text: silently
      // dropping everything up to the next `>` would delete real content.
      tokens.push({ kind: 'text', text: decodeEntities(html.slice(lt, j + 1)) });
    }
    i = j + 1;
  }
  return tokens;
}

interface HtmlNode {
  tag: string;
  text?: string;
  children: HtmlNode[];
}

/** Tags that HTML implicitly closes an open `<p>` for. */
const BLOCK_LEVEL = new Set([
  'p', 'div', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'table', 'tr', 'blockquote', 'pre', 'hr',
]);

/**
 * HTML auto-closes some elements when a sibling starts. mammoth's own output is
 * well formed, but `<p>A<p>B` from any other producer would otherwise nest and
 * merge two paragraphs into one block.
 */
function impliesClose(openTag: string, newTag: string): boolean {
  if (openTag === 'p') return BLOCK_LEVEL.has(newTag);
  if (openTag === 'li') return newTag === 'li';
  if (openTag === 'td' || openTag === 'th') return newTag === 'td' || newTag === 'th' || newTag === 'tr';
  if (openTag === 'tr') return newTag === 'tr';
  return false;
}

function buildHtmlTree(tokens: HtmlToken[]): HtmlNode {
  const root: HtmlNode = { tag: '#root', children: [] };
  const stack: HtmlNode[] = [root];
  const top = (): HtmlNode => stack[stack.length - 1];

  for (const token of tokens) {
    if (token.kind === 'text') {
      if (token.text) top().children.push({ tag: '#text', text: token.text, children: [] });
      continue;
    }
    if (token.kind === 'open') {
      while (stack.length > 1 && impliesClose(top().tag, token.tag)) stack.pop();
      const node: HtmlNode = { tag: token.tag, children: [] };
      top().children.push(node);
      if (!token.selfClosing) stack.push(node);
      continue;
    }
    // Close the nearest matching ancestor; ignore stray end tags entirely.
    let depth = -1;
    for (let k = stack.length - 1; k >= 1; k -= 1) {
      if (stack[k].tag === token.tag) {
        depth = k;
        break;
      }
    }
    if (depth > 0) stack.length = depth;
  }
  return root;
}

/**
 * Nesting cap for the walkers that still recurse. A hand-crafted DOCX can nest
 * markup far deeper than any real document; past this depth RAGLab stops trying
 * to identify structure, but it never throws away the text (see `collectBlocks`).
 */
const MAX_HTML_DEPTH = 100;

/** Indentation is capped separately so a pathological list cannot build huge strings. */
const MAX_LIST_INDENT = 12;

/**
 * Inner text, with `<br>` becoming a newline and `skip` tags not descended into.
 * Iterative: deep nesting must not overflow the stack and lose the document.
 */
function innerText(node: HtmlNode, skip: Set<string> = new Set()): string {
  let out = '';
  const stack: HtmlNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]);
  while (stack.length > 0) {
    const current = stack.pop() as HtmlNode;
    if (current.tag === '#text') {
      out += current.text ?? '';
      continue;
    }
    if (current.tag === 'br') {
      out += '\n';
      continue;
    }
    if (skip.has(current.tag)) continue;
    for (let i = current.children.length - 1; i >= 0; i -= 1) stack.push(current.children[i]);
  }
  return out;
}

const NESTED_BLOCKS = new Set(['ul', 'ol', 'table']);

const cleanInline = (text: string): string =>
  text.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();

type ListTask = { kind: 'list'; node: HtmlNode; depth: number } | { kind: 'line'; text: string };

/**
 * Renders nested `ul`/`ol` as indented lines, in document order. Iterative for
 * the same reason as `innerText`: nesting depth comes from the uploaded file.
 */
function renderList(root: HtmlNode, baseDepth: number): string[] {
  const lines: string[] = [];
  const stack: ListTask[] = [{ kind: 'list', node: root, depth: baseDepth }];
  while (stack.length > 0) {
    const task = stack.pop() as ListTask;
    if (task.kind === 'line') {
      lines.push(task.text);
      continue;
    }
    const ordered = task.node.tag === 'ol';
    const indent = '  '.repeat(Math.min(task.depth, MAX_LIST_INDENT));
    const pending: ListTask[] = [];
    let index = 0;
    for (const child of task.node.children) {
      if (child.tag !== 'li') continue;
      index += 1;
      const own = cleanInline(innerText(child, NESTED_BLOCKS));
      const marker = ordered ? `${index}. ` : '- ';
      if (own) pending.push({ kind: 'line', text: `${indent}${marker}${own.replace(/\n/g, ' ')}` });
      for (const grandchild of child.children) {
        if (grandchild.tag === 'ul' || grandchild.tag === 'ol') {
          pending.push({ kind: 'list', node: grandchild, depth: task.depth + 1 });
        }
      }
    }
    for (let i = pending.length - 1; i >= 0; i -= 1) stack.push(pending[i]);
  }
  return lines;
}

function renderTable(node: HtmlNode): string[] {
  const rows: string[] = [];
  const visit = (current: HtmlNode, depth = 0) => {
    if (depth > MAX_HTML_DEPTH) return;
    for (const child of current.children) {
      if (child.tag === 'tr') {
        const cells = child.children
          .filter((c) => c.tag === 'td' || c.tag === 'th')
          .map((c) => cleanInline(innerText(c, NESTED_BLOCKS)).replace(/\n/g, ' '));
        if (cells.some((c) => c.length > 0)) rows.push(cells.join(' | '));
      } else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
        visit(child, depth + 1);
      }
    }
  };
  visit(node);
  return rows;
}

const CONTAINER_TAGS = new Set(['#root', 'html', 'body', 'div', 'section', 'article', 'main', 'header', 'footer']);

interface DocxBlockDraft {
  type: 'heading' | 'paragraph' | 'list' | 'table' | 'quote' | 'code';
  text: string;
  level?: number;
  confidence: number;
  detector: string;
}

function collectBlocks(node: HtmlNode, out: DocxBlockDraft[], depth = 0): void {
  if (depth > MAX_HTML_DEPTH) {
    // Past the cap RAGLab stops claiming to understand the markup, but the text
    // still belongs to the document, so it is kept as one low-confidence block.
    const text = cleanInline(innerText(node));
    if (text) out.push({ type: 'paragraph', text, confidence: 0.4, detector: 'docx-depth-limit' });
    return;
  }
  for (const child of node.children) {
    const tag = child.tag;
    if (tag === '#text') {
      const text = cleanInline(child.text ?? '');
      if (text) out.push({ type: 'paragraph', text, confidence: 0.6, detector: 'docx-loose-text' });
      continue;
    }
    const heading = /^h([1-6])$/.exec(tag);
    if (heading) {
      const text = cleanInline(innerText(child)).replace(/\n/g, ' ');
      if (text) {
        out.push({
          type: 'heading',
          text,
          level: Number(heading[1]),
          // Word heading levels come from applied paragraph styles, not layout
          // guesswork — but a style can still be misapplied by the author.
          confidence: 0.9,
          detector: 'docx-heading-style',
        });
      }
      continue;
    }
    if (tag === 'ul' || tag === 'ol') {
      const lines = renderList(child, 0);
      if (lines.length > 0) {
        out.push({ type: 'list', text: lines.join('\n'), confidence: 0.9, detector: 'docx-list' });
      }
      continue;
    }
    if (tag === 'table') {
      const rows = renderTable(child);
      if (rows.length > 0) {
        out.push({ type: 'table', text: rows.join('\n'), confidence: 0.9, detector: 'docx-table' });
      }
      continue;
    }
    if (tag === 'blockquote') {
      const text = cleanInline(innerText(child, NESTED_BLOCKS));
      if (text) out.push({ type: 'quote', text, confidence: 0.85, detector: 'docx-quote-style' });
      collectNested(child, out, depth);
      continue;
    }
    if (tag === 'pre') {
      const text = innerText(child).replace(/\s+$/, '');
      if (text.trim()) out.push({ type: 'code', text, confidence: 0.85, detector: 'docx-preformatted' });
      continue;
    }
    if (tag === 'p') {
      const text = cleanInline(innerText(child, NESTED_BLOCKS));
      if (text) out.push({ type: 'paragraph', text, confidence: 0.9, detector: 'docx-paragraph' });
      collectNested(child, out, depth);
      continue;
    }
    if (CONTAINER_TAGS.has(tag)) {
      collectBlocks(child, out, depth + 1);
      continue;
    }
    // Unknown wrapper (span, a, strong at top level, …): keep its text.
    const text = cleanInline(innerText(child, NESTED_BLOCKS));
    if (text) out.push({ type: 'paragraph', text, confidence: 0.6, detector: 'docx-unwrapped-element' });
    collectNested(child, out, depth);
  }
}

/**
 * `innerText` deliberately does not descend into nested lists and tables, so
 * anything an element wraps has to be collected separately — otherwise a list
 * inside a paragraph, a quote or an unrecognised wrapper disappears from the
 * document without a trace.
 */
function collectNested(node: HtmlNode, out: DocxBlockDraft[], depth: number): void {
  for (const child of node.children) {
    if (NESTED_BLOCKS.has(child.tag)) {
      collectBlocks({ tag: '#root', children: [child] }, out, depth + 1);
    }
  }
}

async function loadMammoth(): Promise<MammothLike> {
  // Dynamic so mammoth (and its Node-only zip reader) stays out of the client bundle.
  const mod = (await import('mammoth')) as unknown as MammothLike & { default?: MammothLike };
  return mod.default ?? mod;
}

export const docxParser: DocumentParser = {
  id: 'docx',
  label: 'Word document (mammoth)',

  supports(fileName: string, mimeType: string): boolean {
    return (
      DOCX_EXTENSIONS.includes(fileExtension(fileName)) ||
      DOCX_MIME_TYPES.includes(normalizeMimeType(mimeType))
    );
  },

  async parse(input: ParseInput): Promise<ParsedDocument> {
    const startedAtMs = Date.now();
    const mammoth = await loadMammoth();

    const copy = new Uint8Array(input.bytes);
    const payload = { buffer: copy, arrayBuffer: copy.buffer as ArrayBuffer };

    const diagnostics: Diagnostic[] = [];
    let result: MammothResult;
    try {
      result = await mammoth.convertToHtml(payload, { styleMap: STYLE_MAP });
    } catch {
      // A rejected style map must not cost us the whole document.
      result = await mammoth.convertToHtml(payload);
      diagnostics.push(
        diagnostic(
          'docx.style_map_rejected',
          'info',
          'The extra Title/Subtitle/Quote style mappings were rejected; falling back to mammoth defaults, so Word Title paragraphs may appear as ordinary text.',
          'parse',
        ),
      );
    }

    const drafts: DocxBlockDraft[] = [];
    collectBlocks(buildHtmlTree(tokenizeHtml(result.value)), drafts);

    const builder = new BlockBuilder('blk');
    drafts.forEach((draft, index) => {
      // A leading level-1 heading is the document title by Word convention — but
      // Word's Title style and Heading 1 both arrive here as `h1`, so calling it
      // the title is a guess about placement and carries a lower confidence than
      // the style-derived heading level itself.
      const isTitle = index === 0 && draft.type === 'heading' && draft.level === 1;
      builder.push({
        type: isTitle ? 'title' : draft.type,
        text: draft.text,
        ...(draft.level !== undefined ? { level: draft.level } : {}),
        confidence: isTitle ? 0.8 : draft.confidence,
        detector: isTitle ? 'docx-leading-h1-as-title' : draft.detector,
      });
    });

    const warnings = result.messages.filter((m) => m.type !== 'info');
    if (warnings.length > 0) {
      diagnostics.push(
        diagnostic(
          'docx.converter_warnings',
          'info',
          `mammoth reported ${warnings.length} conversion warning(s); some styling or embedded content was not converted.`,
          'parse',
          { examples: warnings.slice(0, 5).map((m) => excerpt(m.message, 120)) },
        ),
      );
    }

    const notes = [
      'Heading levels come from the applied Word paragraph styles (Heading 1–6, Title, Subtitle), not from layout guesswork.',
      'DOCX has no page model — pagination is produced by the renderer, not stored in the file — so every block has an undefined page number and page-based filters will not work for this document.',
      'Images, footnote markers and character-level formatting are dropped; only text, list structure and table cells are kept.',
      'Word document properties (title, author, created date) are not read — the converter exposes only the document body — so those fields stay empty and the title falls back to the first heading or the file name.',
    ];

    const body = builder.text;
    return buildParsedDocument({
      id: input.documentId ?? newDocumentId(),
      name: input.fileName,
      mimeType: input.mimeType || DOCX_MIME_TYPES[0],
      sizeBytes: input.bytes.byteLength,
      format: 'docx',
      text: body,
      blocks: builder.blocks,
      extracted: { hasEmbeddedText: body.trim().length > 0 },
      assigned: input.assigned ?? {},
      parser: { id: 'docx', label: 'Word document (mammoth)', notes },
      diagnostics,
      startedAtMs,
      titleFallbacks: [
        attributeInferred(collapseWhitespace(fileNameStem(input.fileName)), 0.35, 'filename-stem'),
      ],
    });
  },
};

export default docxParser;
