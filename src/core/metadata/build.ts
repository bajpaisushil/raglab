import type {
  ChunkMetadata,
  MetadataProvenance,
  ParsedDocument,
  ProvenanceKind,
} from '@/core/types';
import { sectionPathFor } from '@/core/document/structure';
import { excerpt } from '@/core/util/text';

/**
 * Section titles and headings are inferred from layout, so a mis-detected
 * heading can be an entire paragraph. Capping keeps a bad guess from bloating
 * every chunk's metadata (and the vector-store payload) while still showing the
 * developer enough to recognise the mistake.
 */
const MAX_LABEL_CHARS = 160;

export interface BuildChunkMetadataArgs {
  doc: ParsedDocument;
  sectionId?: string;
  page?: number;
  pageEnd?: number;
  heading?: string;
}

export interface BuiltChunkMetadata {
  metadata: ChunkMetadata;
  provenance: MetadataProvenance;
}

/**
 * Page numbers are 1-based when a format has pages at all. A non-integer or
 * non-positive page is a parser bug, and recording it would turn a wrong number
 * into a wrong *citation*, so it is dropped instead.
 */
function pageNumber(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.trunc(value);
  return n >= 1 ? n : undefined;
}

/** Collapses whitespace, caps length, and maps blank to `undefined`. */
function label(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = excerpt(value, MAX_LABEL_CHARS);
  return clean.length > 0 ? clean : undefined;
}

function assign<K extends keyof ChunkMetadata>(
  metadata: ChunkMetadata,
  provenance: MetadataProvenance,
  key: K,
  value: ChunkMetadata[K] | undefined,
  kind: ProvenanceKind,
): void {
  if (value === undefined || value === null) return;
  if (typeof value === 'string' && value.trim().length === 0) return;
  if (Array.isArray(value) && value.length === 0) return;
  if (typeof value === 'number' && !Number.isFinite(value)) return;
  metadata[key] = value;
  provenance[key] = kind;
}

/**
 * Prefers the document's own creation date when the file carried one; otherwise
 * falls back to ingest time. Ingest time (rather than `Date.now()`) keeps every
 * chunk of a document on one timestamp, so re-chunking does not churn metadata.
 */
function resolveCreatedAt(doc: ParsedDocument): { value: string; kind: ProvenanceKind } {
  const fromFile = doc.extracted?.creationDate;
  if (typeof fromFile === 'string' && fromFile.trim().length > 0) {
    const ms = Date.parse(fromFile);
    if (!Number.isNaN(ms)) return { value: new Date(ms).toISOString(), kind: 'extracted' };
  }
  const ingested = Date.parse(doc.parsedAt ?? '');
  return {
    value: Number.isNaN(ingested) ? new Date().toISOString() : new Date(ingested).toISOString(),
    kind: 'assigned',
  };
}

function cleanCustom(custom: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!custom) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(custom)) {
    const name = key.trim();
    if (name.length === 0 || typeof value !== 'string') continue;
    const text = value.trim();
    if (text.length === 0) continue;
    out[name] = text;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Assembles a chunk's metadata together with a per-field record of *how* each
 * value came to exist. The provenance record is the point of the exercise: it
 * is what lets the Chunk Inspector separate "page 3" (read from the PDF) from
 * "section: Annual Leave" (guessed from a bold line).
 */
export function buildChunkMetadata(args: BuildChunkMetadataArgs): BuiltChunkMetadata {
  const { doc, sectionId } = args;
  const page = pageNumber(args.page);
  const pageEnd = pageNumber(args.pageEnd);
  const sections = Array.isArray(doc.sections) ? doc.sections : [];
  const assignedByUser = doc.assigned ?? {};

  const metadata: ChunkMetadata = { documentId: doc.id, documentName: doc.name };
  // documentId/documentName are read off the file RAGLab ingested, not guessed;
  // everything below records which of the three kinds it actually is.
  const provenance: MetadataProvenance = { documentId: 'extracted', documentName: 'extracted' };

  assign(metadata, provenance, 'page', page, 'extracted');
  // Only meaningful as a *span*, and only forwards: a `pageEnd` that is not
  // strictly after `page` would assert a page range the chunk does not have.
  assign(
    metadata,
    provenance,
    'pageEnd',
    page !== undefined && pageEnd !== undefined && pageEnd > page ? pageEnd : undefined,
    'extracted',
  );

  const sectionPath = (sectionId ? sectionPathFor(sections, sectionId) : [])
    .map((part) => label(part))
    .filter((part): part is string => part !== undefined);

  assign(metadata, provenance, 'sectionPath', sectionPath.length > 0 ? sectionPath : undefined, 'inferred');

  const top = sectionPath[0];
  const innermost = sectionPath[sectionPath.length - 1];
  assign(metadata, provenance, 'section', top, 'inferred');
  // A single-level path means the section *is* the top level; emitting the same
  // string twice would imply a depth the document does not have.
  assign(metadata, provenance, 'subsection', innermost !== undefined && innermost !== top ? innermost : undefined, 'inferred');
  assign(metadata, provenance, 'heading', label(args.heading) ?? innermost, 'inferred');

  const language = doc.inferred?.language;
  if (language) assign(metadata, provenance, 'language', label(language.value), language.provenance.kind);

  // Assigned values win over inference: the operator knows their corpus, RAGLab
  // is only guessing from layout.
  const inferredType = doc.inferred?.documentType;
  const assignedType = label(assignedByUser.documentType);
  if (assignedType !== undefined) {
    assign(metadata, provenance, 'documentType', assignedType, 'assigned');
  } else if (inferredType) {
    assign(metadata, provenance, 'documentType', label(inferredType.value), inferredType.provenance.kind);
  }

  assign(metadata, provenance, 'version', label(assignedByUser.version), 'assigned');
  assign(metadata, provenance, 'source', label(assignedByUser.source), 'assigned');
  assign(metadata, provenance, 'tenantId', label(assignedByUser.tenantId), 'assigned');
  assign(metadata, provenance, 'department', label(assignedByUser.department), 'assigned');
  assign(metadata, provenance, 'accessLevel', label(assignedByUser.accessLevel), 'assigned');

  const custom = cleanCustom(assignedByUser.custom);
  if (custom) {
    assign(metadata, provenance, 'custom', custom, 'assigned');
    // Dotted entries as well, so the inspector can attribute an individual
    // custom field without special-casing the nested record.
    for (const key of Object.keys(custom)) provenance[`custom.${key}`] = 'assigned';
  }

  const createdAt = resolveCreatedAt(doc);
  assign(metadata, provenance, 'createdAt', createdAt.value, createdAt.kind);

  return { metadata, provenance };
}
