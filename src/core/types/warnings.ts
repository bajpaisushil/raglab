export type Severity = 'info' | 'warn' | 'error';

/**
 * Every warning surfaced anywhere in RAGLab uses this shape so the Execution
 * Trace can aggregate them from parsing, chunking, retrieval and evaluation
 * without special-casing each stage.
 */
export interface Diagnostic {
  id: string;
  /** Stable machine code, e.g. `chunk.exceeds_max_size`. */
  code: string;
  severity: Severity;
  message: string;
  /** Pipeline stage that raised it. */
  stage: string;
  /** Free-form structured detail. Must never contain raw document text beyond a short excerpt. */
  detail?: Record<string, unknown>;
}

export function diagnostic(
  code: string,
  severity: Severity,
  message: string,
  stage: string,
  detail?: Record<string, unknown>,
): Diagnostic {
  return { id: `${stage}:${code}:${message.slice(0, 40)}`, code, severity, message, stage, detail };
}
