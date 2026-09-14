import type { Diagnostic } from './warnings';

export type TraceStage =
  | 'upload'
  | 'parse'
  | 'structure'
  | 'chunk'
  | 'metadata'
  | 'embed'
  | 'index'
  | 'query-embed'
  | 'filter'
  | 'search'
  | 'rerank'
  | 'context'
  | 'llm'
  | 'evaluate'
  | 'cleanup';

export interface TraceEvent {
  id: string;
  stage: TraceStage;
  label: string;
  /** Milliseconds since the trace started. */
  tOffsetMs: number;
  durationMs: number;
  status: 'ok' | 'warn' | 'error' | 'skipped';
  /** Structured detail. Never contains raw document text. */
  detail?: Record<string, unknown>;
}

export interface ExecutionTrace {
  id: string;
  experimentId: string;
  startedAt: string;
  events: TraceEvent[];
  diagnostics: Diagnostic[];
  totalMs: number;
}
