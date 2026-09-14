import type { Chunk, ChunkSetStats, Experiment, ParsedDocument } from '@/core/types';
import type { RagEngine } from '@/core/experiments';

/**
 * Projections used by the HTTP API. Two rules drive these:
 *  - never return more document text than the caller asked for (responses are
 *    paginated, and full document text is only returned when explicitly
 *    requested);
 *  - never return anything that is not already visible to the caller who owns
 *    the experiment.
 */

export function documentSummary(doc: ParsedDocument) {
  return {
    id: doc.id,
    name: doc.name,
    format: doc.format,
    sizeBytes: doc.sizeBytes,
    stats: doc.stats,
    extracted: doc.extracted,
    inferred: doc.inferred,
    assigned: doc.assigned,
    parser: doc.parser,
    diagnostics: doc.diagnostics,
    sections: doc.sections,
    parsedAt: doc.parsedAt,
    parseDurationMs: doc.parseDurationMs,
  };
}

export interface Page<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
}

export function paginate<T>(items: T[], offset: number, limit: number): Page<T> {
  const start = Math.max(0, offset);
  const end = Math.min(items.length, start + Math.max(1, limit));
  return { items: items.slice(start, end), total: items.length, offset: start, limit };
}

export function chunkSummary(chunk: Chunk, includeText: boolean) {
  return {
    id: chunk.id,
    index: chunk.index,
    documentId: chunk.documentId,
    documentName: chunk.documentName,
    characters: chunk.characters,
    estimatedTokens: chunk.estimatedTokens,
    charStart: chunk.charStart,
    charEnd: chunk.charEnd,
    overlapPrevChars: chunk.overlapPrevChars,
    overlapNextChars: chunk.overlapNextChars,
    strategy: chunk.strategy,
    sectionId: chunk.sectionId,
    metadata: chunk.metadata,
    metadataProvenance: chunk.metadataProvenance,
    diagnostics: chunk.diagnostics,
    ...(includeText ? { text: chunk.text } : {}),
  };
}

export interface RagEngineView {
  experiment: Experiment;
  counts: Experiment['counts'];
  chunkStats: ChunkSetStats | null;
  isIndexed: boolean;
  msRemaining: number;
  approximateBytes: number;
  documents: ReturnType<typeof documentSummary>[];
}

export function engineView(engine: RagEngine): RagEngineView {
  return {
    experiment: engine.experiment,
    counts: engine.experiment.counts,
    chunkStats: engine.chunkSet?.stats ?? null,
    isIndexed: engine.isIndexed,
    msRemaining: engine.msRemaining(),
    approximateBytes: engine.approximateBytes,
    documents: engine.documents.map(documentSummary),
  };
}
