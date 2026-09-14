import type { Attributed, Provenance } from './provenance';
import type { AssignedMetadata } from './metadata';
import type { Diagnostic } from './warnings';

export type DocumentFormat = 'pdf' | 'txt' | 'md' | 'docx';

export type DocumentBlockType =
  | 'title'
  | 'heading'
  | 'paragraph'
  | 'list'
  | 'table'
  | 'code'
  | 'quote'
  | 'unknown';

/**
 * The smallest structural unit a parser emits. `text`, `page` and `bbox` are
 * *extracted*; `type` and `level` are usually *inferred* — hence the explicit
 * provenance field on every block.
 */
export interface DocumentBlock {
  id: string;
  type: DocumentBlockType;
  text: string;
  /** 1-based page number when the source format has pages. */
  page?: number;
  /** Heading depth, 1 = top level. Only meaningful for `heading`/`title`. */
  level?: number;
  /** Position of this block in reading order. */
  order: number;
  /** Offsets into ParsedDocument.text so chunks can be mapped back to blocks. */
  charStart: number;
  charEnd: number;
  /** Glyph bounding box in PDF user-space units, when the parser can supply it. */
  bbox?: { x0: number; y0: number; x1: number; y1: number };
  /** How `type`/`level` were determined. */
  provenance: Provenance;
}

/** A node in the inferred section tree. Always heuristic. */
export interface DocumentSection {
  id: string;
  title: string;
  level: number;
  page?: number;
  /** Blocks belonging to this section, excluding its own heading block. */
  blockIds: string[];
  headingBlockId?: string;
  parentId?: string;
  children: DocumentSection[];
  /** Breadcrumb from the root, inclusive of this node's title. */
  path: string[];
  charStart: number;
  charEnd: number;
  confidence: number;
}

/** Facts read straight out of the file. */
export interface ExtractedFacts {
  pageCount?: number;
  characters: number;
  words: number;
  /** False for scanned/image-only PDFs — a critical honesty signal. */
  hasEmbeddedText: boolean;
  fileTitle?: string;
  author?: string;
  producer?: string;
  creationDate?: string;
}

/** Structure RAGLab guessed. Every field carries its own confidence. */
export interface InferredStructure {
  title?: Attributed<string>;
  language?: Attributed<string>;
  documentType?: Attributed<string>;
  headingCount: number;
  maxHeadingDepth: number;
  /** 0..1 — how confident the parser is in the section tree as a whole. */
  structureConfidence: number;
}

export interface ParsedDocument {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  format: DocumentFormat;

  /** Normalized full text. All block/chunk offsets refer to this string. */
  text: string;
  blocks: DocumentBlock[];
  sections: DocumentSection[];

  extracted: ExtractedFacts;
  inferred: InferredStructure;
  assigned: AssignedMetadata;

  parser: { id: string; label: string; notes: string[] };
  diagnostics: Diagnostic[];
  stats: {
    characters: number;
    words: number;
    estimatedTokens: number;
    blocks: number;
    sections: number;
    pages: number;
  };
  parsedAt: string;
  parseDurationMs: number;
}

/** Lightweight reference kept on the experiment, without the full text. */
export interface DocumentRef {
  id: string;
  name: string;
  format: DocumentFormat;
  sizeBytes: number;
  pages: number;
  blocks: number;
  sections: number;
  characters: number;
  estimatedTokens: number;
  addedAt: string;
  structureConfidence: number;
  hasEmbeddedText: boolean;
}
