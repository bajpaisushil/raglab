import type { ChunkMetadata, MetadataProvenance } from './metadata';
import type { Diagnostic } from './warnings';

export type ChunkingStrategy = 'fixed' | 'recursive' | 'sentence' | 'structure';

export type SizeUnit = 'characters' | 'tokens';

export interface ChunkingConfig {
  strategy: ChunkingStrategy;
  /** Target chunk size, expressed in `unit`. */
  chunkSize: number;
  /** Overlap carried from the previous chunk, in `unit`. */
  chunkOverlap: number;
  /** Chunks smaller than this are merged forward where possible. */
  minChunkSize: number;
  /** Hard ceiling. A chunk exceeding this raises a diagnostic. */
  maxChunkSize: number;
  unit: SizeUnit;

  /** `recursive` only: split priority, most-preferred boundary first. */
  separators: string[];
  /** `sentence` only: pack this many sentences per chunk (0 = size-driven). */
  sentencesPerChunk: number;
  /** `structure` only: never let a chunk cross a section boundary. */
  respectSectionBoundaries: boolean;
  /** `structure` only: prepend the section heading to each chunk body. */
  keepHeadingWithBody: boolean;

  /** Collapse runs of whitespace in the emitted chunk text. */
  stripWhitespace: boolean;
}

export const DEFAULT_CHUNKING: ChunkingConfig = {
  strategy: 'recursive',
  chunkSize: 500,
  chunkOverlap: 50,
  minChunkSize: 80,
  maxChunkSize: 1200,
  unit: 'characters',
  separators: ['\n\n', '\n', '. ', ' ', ''],
  sentencesPerChunk: 0,
  respectSectionBoundaries: true,
  keepHeadingWithBody: true,
  stripWhitespace: true,
};

export interface Chunk {
  id: string;
  /** Position within the whole chunk set, 0-based. */
  index: number;
  documentId: string;
  documentName: string;

  text: string;
  /** Offsets into ParsedDocument.text. */
  charStart: number;
  charEnd: number;

  characters: number;
  estimatedTokens: number;

  /** Blocks this chunk draws from, for highlight-in-document. */
  blockIds: string[];
  /** Section this chunk was attributed to, if any. */
  sectionId?: string;

  metadata: ChunkMetadata;
  metadataProvenance: MetadataProvenance;

  /** Characters of text shared with the previous / next chunk. */
  overlapPrevChars: number;
  overlapNextChars: number;

  strategy: ChunkingStrategy;
  diagnostics: Diagnostic[];
}

export interface ChunkSetStats {
  total: number;
  totalCharacters: number;
  totalTokens: number;
  avgCharacters: number;
  avgTokens: number;
  minTokens: number;
  maxTokens: number;
  medianTokens: number;
  p90Tokens: number;
  /** Count of chunks below `minChunkSize` / above `maxChunkSize`. */
  underMin: number;
  overMax: number;
  withoutSection: number;
  withoutPage: number;
  /** Fraction of total characters duplicated by overlap, 0..1. */
  overlapRatio: number;
  /** Token-count histogram for the chart in the Chunk Inspector. */
  histogram: { bucketStart: number; bucketEnd: number; count: number }[];
}

export interface ChunkSet {
  chunks: Chunk[];
  stats: ChunkSetStats;
  config: ChunkingConfig;
  diagnostics: Diagnostic[];
  durationMs: number;
}
