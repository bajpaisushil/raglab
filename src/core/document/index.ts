import type { AssignedMetadata, Diagnostic, DocumentFormat, ParseInput, ParsedDocument } from '@/core/types';
import { getParser, SUPPORTED_EXTENSIONS, SUPPORTED_MIME_TYPES } from '@/providers/parsers';
import { estimateTokens } from '@/core/util/tokens';
import { excerpt } from '@/core/util/text';
import { countWords, flattenSections, verifyBlockOffsets } from './structure';

export { inferStructure, assignBlockSections, sectionPathFor } from './structure';

/** Parser id -> document format. Keeps format detection and parser choice in sync. */
const FORMAT_BY_PARSER_ID: Record<string, DocumentFormat> = {
  txt: 'txt',
  markdown: 'md',
  pdf: 'pdf',
  docx: 'docx',
};

export function detectFormat(fileName: string, mimeType: string): DocumentFormat | null {
  const parser = getParser(fileName, mimeType);
  if (!parser) return null;
  return FORMAT_BY_PARSER_ID[parser.id] ?? null;
}

function mergeAssigned(base: AssignedMetadata, override?: AssignedMetadata): AssignedMetadata {
  if (!override) return base;
  const merged: AssignedMetadata = { ...base, ...override };
  const custom = { ...(base.custom ?? {}), ...(override.custom ?? {}) };
  if (Object.keys(custom).length > 0) merged.custom = custom;
  else delete merged.custom;
  return merged;
}

/** Diagnostic ids are deterministic, so re-running a check cannot duplicate it. */
function dedupeDiagnostics(list: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return list.filter((d) => {
    if (seen.has(d.id)) return false;
    seen.add(d.id);
    return true;
  });
}

/**
 * Parses a file through the parser registry. Derived fields are recomputed here
 * rather than trusted from the parser, so every ParsedDocument in the system has
 * stats that genuinely describe its own `text`, and the charStart/charEnd
 * invariant is re-checked at the module boundary rather than assumed.
 */
export async function parseFile(input: ParseInput): Promise<ParsedDocument> {
  const startedAtMs = Date.now();
  if (!input || typeof input !== 'object') {
    throw new Error('parseFile requires a ParseInput object with fileName, mimeType and bytes.');
  }
  const fileName = typeof input.fileName === 'string' ? input.fileName : '';
  const mimeType = typeof input.mimeType === 'string' ? input.mimeType : '';
  // `bytes` reaches TextDecoder/pdf.js/mammoth directly; a wrong type there
  // fails deep inside a dependency with an opaque message.
  if (!(input.bytes instanceof Uint8Array)) {
    throw new Error(
      `Cannot parse "${excerpt(fileName, 80) || 'unnamed file'}": ParseInput.bytes must be a Uint8Array.`,
    );
  }

  const parser = getParser(fileName, mimeType);
  if (!parser) {
    throw new Error(
      `Unsupported document format: "${excerpt(fileName, 80) || 'unnamed file'}" ` +
        `(${excerpt(mimeType, 60) || 'no MIME type'}). ` +
        `RAGLab can parse ${SUPPORTED_EXTENSIONS.join(', ')} ` +
        `(MIME types: ${SUPPORTED_MIME_TYPES.join(', ')}).`,
    );
  }

  const doc = await parser.parse({ ...input, fileName, mimeType });
  const pagesSeen = doc.blocks.reduce((max, block) => Math.max(max, block.page ?? 0), 0);
  const characters = doc.text.length;
  const words = countWords(doc.text);

  return {
    ...doc,
    assigned: mergeAssigned(doc.assigned, input.assigned),
    extracted: { ...doc.extracted, characters, words },
    diagnostics: dedupeDiagnostics([
      ...doc.diagnostics,
      ...verifyBlockOffsets(doc.blocks, doc.text),
    ]),
    stats: {
      characters,
      words,
      estimatedTokens: estimateTokens(doc.text),
      blocks: doc.blocks.length,
      sections: flattenSections(doc.sections).length,
      pages: doc.extracted.pageCount ?? pagesSeen,
    },
    parsedAt: new Date().toISOString(),
    parseDurationMs: Math.max(0, Date.now() - startedAtMs),
  };
}
