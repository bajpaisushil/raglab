import type { ChunkingConfig } from './chunk';
import type { RetrievalConfig } from './retrieval';
import type { AssignedMetadata } from './metadata';
import type { DocumentRef } from './document';
import type { EvaluationCase } from './evaluation';

export interface ProviderSelection {
  embedding: string;
  vectorStore: string;
  llm: string;
  reranker: string;
}

export interface ContextTemplate {
  system: string;
  /** Header lines to include above each context block. */
  includeDocumentName: boolean;
  includePage: boolean;
  includeSection: boolean;
  includeCitationLabel: boolean;
  /** Separator placed between context blocks. */
  blockSeparator: string;
}

export interface ExperimentConfig {
  chunking: ChunkingConfig;
  retrieval: RetrievalConfig;
  providers: ProviderSelection;
  /** Metadata assigned to every document added to this experiment. */
  assignedMetadata: AssignedMetadata;
  context: ContextTemplate;
}

export type ExperimentStatus = 'draft' | 'parsed' | 'chunked' | 'indexed' | 'expired';

/**
 * An experiment is the unit of ephemerality. Everything derived from an upload
 * — text, blocks, chunks, vectors — lives under one experiment id and is
 * deleted together, either on demand or when `expiresAt` passes.
 */
export interface Experiment {
  id: string;
  label: string;
  createdAt: string;
  expiresAt: string;
  ttlMinutes: number;
  clonedFrom?: string;
  /** `demo` experiments use the bundled synthetic document. */
  source: 'demo' | 'upload';
  /**
   * `local`  — everything runs in the browser; no document text leaves the device.
   * `server` — pipeline runs in a Next.js route, required for external providers.
   */
  execution: 'local' | 'server';
  status: ExperimentStatus;
  config: ExperimentConfig;
  documents: DocumentRef[];
  evaluationCases: EvaluationCase[];
  counts: {
    documents: number;
    blocks: number;
    sections: number;
    chunks: number;
    vectors: number;
  };
  lastEvaluationRunId?: string;
}

export interface ExperimentSummary {
  id: string;
  label: string;
  createdAt: string;
  expiresAt: string;
  status: ExperimentStatus;
  source: 'demo' | 'upload';
  documents: number;
  chunks: number;
  vectors: number;
  clonedFrom?: string;
}
