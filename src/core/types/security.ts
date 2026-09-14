import type { Severity } from './warnings';

/**
 * A span of retrieved text that looks like it is addressing the language model
 * rather than stating a fact. Detection is pattern-based and therefore both
 * over- and under-inclusive; RAGLab surfaces findings as warnings and never
 * silently drops content on their basis.
 */
export interface InjectionFinding {
  ruleId: string;
  label: string;
  severity: Severity;
  /** Short excerpt of the matching span. Never the whole chunk. */
  excerpt: string;
  charStart: number;
  charEnd: number;
  explanation: string;
}

export interface InjectionScan {
  findings: InjectionFinding[];
  /** Highest severity found, or null when clean. */
  maxSeverity: Severity | null;
}
