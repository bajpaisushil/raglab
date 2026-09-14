import type { DocumentParser } from '@/core/types';
import { fileExtension, normalizeMimeType } from '@/core/document/structure';
import { docxParser, DOCX_EXTENSIONS, DOCX_MIME_TYPES } from './docx';
import { markdownParser, MARKDOWN_EXTENSIONS, MARKDOWN_MIME_TYPES } from './markdown';
import { pdfParser, PDF_EXTENSIONS, PDF_MIME_TYPES } from './pdf';
import { txtParser, TXT_EXTENSIONS, TXT_MIME_TYPES } from './txt';

interface ParserEntry {
  parser: DocumentParser;
  extensions: string[];
  mimeTypes: string[];
}

const REGISTRY: ParserEntry[] = [
  { parser: txtParser, extensions: TXT_EXTENSIONS, mimeTypes: TXT_MIME_TYPES },
  { parser: markdownParser, extensions: MARKDOWN_EXTENSIONS, mimeTypes: MARKDOWN_MIME_TYPES },
  { parser: pdfParser, extensions: PDF_EXTENSIONS, mimeTypes: PDF_MIME_TYPES },
  { parser: docxParser, extensions: DOCX_EXTENSIONS, mimeTypes: DOCX_MIME_TYPES },
];

export const PARSERS: DocumentParser[] = REGISTRY.map((entry) => entry.parser);

/**
 * The formats RAGLab advertises. The registry additionally tolerates a few
 * aliases (`.text`, `.log`, `.mdown`) so a direct API call is not rejected on a
 * technicality, but these are the ones the UI offers.
 */
export const SUPPORTED_EXTENSIONS: string[] = ['.pdf', '.txt', '.md', '.markdown', '.docx'];

export const SUPPORTED_MIME_TYPES: string[] = Array.from(
  new Set(REGISTRY.flatMap((entry) => entry.mimeTypes)),
);

/** Lowercased extension including the dot, or `''` when the name has none. */
export const extensionOf = (fileName: string): string => fileExtension(fileName);

/**
 * Extension first, then MIME type: browsers routinely report
 * `application/octet-stream` for uploads, so the file name is the more reliable
 * signal when both are present.
 */
export function getParser(fileName: string, mimeType: string): DocumentParser | null {
  const ext = extensionOf(fileName);
  if (ext) {
    const byExtension = REGISTRY.find((entry) => entry.extensions.includes(ext));
    if (byExtension) return byExtension.parser;
  }
  const mime = normalizeMimeType(mimeType);
  if (mime) {
    const byMime = REGISTRY.find((entry) => entry.mimeTypes.includes(mime));
    if (byMime) return byMime.parser;
  }
  return null;
}

export { txtParser } from './txt';
export { markdownParser } from './markdown';
export { pdfParser } from './pdf';
export { docxParser } from './docx';
