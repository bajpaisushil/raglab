import type { Diagnostic } from './warnings';
import type { AnswerRun } from './retrieval';

export interface EvaluationCase {
  id: string;
  question: string;
  expectedAnswer?: string;
  /**
   * Free-text source hints, e.g. `Employee Leave Policy` or `page 3`.
   * Matched loosely against retrieved chunk metadata.
   */
  expectedSources?: string[];
  tags?: string[];
}

/**
 * How a metric was computed. RAGLab never presents a heuristic score as ground
 * truth — the UI renders this label next to every number.
 */
export type MetricKind = 'heuristic' | 'llm-judge' | 'exact';

export type MetricConfidence = 'low' | 'medium' | 'high';

export interface MetricScore {
  id: string;
  label: string;
  /** 0..1, or null when the metric is not computable for this case. */
  value: number | null;
  kind: MetricKind;
  confidence: MetricConfidence;
  /** Plain-language description of exactly what was measured. */
  explanation: string;
  /** Why the metric could not be computed, when value is null. */
  notApplicableReason?: string;
  details?: Record<string, unknown>;
}

export interface EvaluationCaseResult {
  caseId: string;
  question: string;
  answer: string;
  run: AnswerRun;
  metrics: MetricScore[];
  diagnostics: Diagnostic[];
  latencyMs: number;
}

export interface EvaluationRun {
  id: string;
  experimentId: string;
  experimentLabel: string;
  /** Config snapshot so comparisons stay meaningful after the config changes. */
  configSummary: Record<string, string | number | boolean>;
  caseResults: EvaluationCaseResult[];
  /** Mean of each metric across cases where it was computable. */
  aggregate: MetricScore[];
  startedAt: string;
  finishedAt: string;
  totalLatencyMs: number;
  medianLatencyMs: number;
  /** Whether any metric in this run used an external LLM judge. */
  usedLlmJudge: boolean;
  diagnostics: Diagnostic[];
}

export interface ComparisonRow {
  metricId: string;
  label: string;
  kind: MetricKind;
  /** Keyed by evaluation-run id. */
  values: Record<string, number | null>;
  /** Run id with the best value, or null when tied/incomparable. */
  bestRunId: string | null;
  /** True when lower is better (e.g. latency). */
  lowerIsBetter: boolean;
}

export interface ComparisonReport {
  runs: { id: string; experimentId: string; label: string; configSummary: Record<string, string | number | boolean> }[];
  rows: ComparisonRow[];
  /** Config keys that differ between the compared runs. */
  differingConfigKeys: string[];
  notes: string[];
}
