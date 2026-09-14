import type { ProvenanceKind } from './provenance';

/**
 * Metadata attached to every chunk. This is a first-class RAGLab feature:
 * metadata is what makes retrieval *safe* (tenant isolation, access level) and
 * what makes it *good* (section, page, version).
 */
export interface ChunkMetadata {
  // --- identity (extracted / assigned at ingest) ---
  documentId: string;
  documentName: string;

  // --- directly extracted from the document ---
  page?: number;
  /** Set when a chunk spans a page boundary. */
  pageEnd?: number;

  // --- inferred document structure (heuristic, may be wrong) ---
  section?: string;
  subsection?: string;
  heading?: string;
  /** Full heading breadcrumb, outermost first. */
  sectionPath?: string[];

  // --- inferred or assigned descriptors ---
  documentType?: string;
  language?: string;
  version?: string;

  // --- application-defined access control / routing ---
  tenantId?: string;
  department?: string;
  accessLevel?: string;

  source?: string;
  createdAt?: string;

  /** Arbitrary user-defined string fields. */
  custom?: Record<string, string>;
}

/**
 * Per-field record of *how* each metadata value came to exist. The Chunk
 * Inspector renders this so a developer can tell "page 3" (read from the PDF)
 * apart from "section: Annual Leave" (guessed from a bold line).
 */
export type MetadataProvenance = Record<string, ProvenanceKind>;

/** Application-defined metadata the user assigns to a whole document. */
export interface AssignedMetadata {
  tenantId?: string;
  department?: string;
  accessLevel?: string;
  version?: string;
  documentType?: string;
  source?: string;
  custom?: Record<string, string>;
}

export type FilterOperator =
  | 'eq'
  | 'ne'
  | 'in'
  | 'nin'
  | 'contains'
  | 'startsWith'
  | 'exists'
  | 'notExists'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte';

export type FilterValue = string | number | boolean | Array<string | number>;

export interface MetadataFilterClause {
  id: string;
  /** Dotted path into ChunkMetadata, e.g. `department` or `custom.region`. */
  field: string;
  op: FilterOperator;
  value?: FilterValue;
  enabled: boolean;
}

export interface MetadataFilter {
  combinator: 'and' | 'or';
  clauses: MetadataFilterClause[];
}

export const EMPTY_FILTER: MetadataFilter = { combinator: 'and', clauses: [] };

/** Fields RAGLab knows about, used to drive filter builder autocomplete. */
export const KNOWN_METADATA_FIELDS = [
  'documentId',
  'documentName',
  'page',
  'section',
  'subsection',
  'heading',
  'documentType',
  'language',
  'version',
  'tenantId',
  'department',
  'accessLevel',
  'source',
] as const;
