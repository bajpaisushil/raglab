import type {
  AnswerRun,
  Chunk,
  Diagnostic,
  EvaluationCase,
  EvaluationCaseResult,
  EvaluationRun,
  Experiment,
  LLMProvider,
  MetricConfidence,
  MetricScore,
} from '@/core/types';
import { diagnostic } from '@/core/types';
import type { RetrievalDeps } from '@/core/retrieval';
import { runAnswer } from '@/core/retrieval';
import { runId } from '@/core/util/ids';
import { mean, median } from '@/core/util/stats';
import { excerpt } from '@/core/util/text';
import { METRIC_IDS, METRIC_INFO, computeCaseMetrics, llmJudgeMetrics, redactCredentials } from './metrics';
import { SMALL_EVAL_SET } from './compare';

/**
 * The evaluation harness.
 *
 * Cases run one at a time, never in parallel. Timings are one of the reported
 * metrics, and concurrent cases would contend for the same CPU and the same
 * provider rate limit, turning latency into a measure of how many cases were in
 * flight. Sequential is slower and honest.
 *
 * Aggregation follows the same rule as the individual metrics: the mean is
 * taken over the cases where the metric was computable, and the number of
 * contributing cases travels with the score. An average over 2 of 10 cases must
 * never look like an average over 10.
 */

export interface EvaluationArgs {
  experiment: Experiment;
  cases: EvaluationCase[];
  chunks: Chunk[];
  namespace: string;
  deps: RetrievalDeps & { llm: LLMProvider };
  onProgress?: (done: number, total: number) => void;
  /**
   * Opt in to the external LLM judge. Off by default and ignored unless the
   * selected LLM provider is external: no evaluation run may ever make a paid,
   * off-device call as a side effect of clicking "run evaluation".
   */
  useLlmJudge?: boolean;
}

export {
  METRIC_INFO,
  METRIC_IDS,
  matchesExpectedSource,
  explainExpectedSourceMatch,
  computeCaseMetrics,
  llmJudgeMetrics,
  retrievalPrecision,
  retrievalRecall,
  contextPrecision,
  contextRecall,
  answerRelevance,
  groundedness,
  citationCorrectness,
  latencyMs,
} from './metrics';
export type { MetricInfo, SourceCandidate, SourceMatchVia, SourceMatchExplanation } from './metrics';
export { compareRuns, CONFIG_SUMMARY_ALIASES, NOISE_POINTS, SMALL_EVAL_SET } from './compare';

const CONFIDENCE_RANK: Record<MetricConfidence, number> = { low: 0, medium: 1, high: 2 };

const now = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

function lowestConfidence(scores: MetricScore[]): MetricConfidence {
  let worst: MetricConfidence = 'high';
  for (const s of scores) if (CONFIDENCE_RANK[s.confidence] < CONFIDENCE_RANK[worst]) worst = s.confidence;
  return worst;
}

/**
 * Mean of one metric across cases, carrying its own coverage.
 *
 * `details.casesContributing` is not decoration: a 90% groundedness computed
 * from two of ten cases is a different claim from one computed from all ten,
 * and the UI has no other way to tell them apart.
 */
function aggregateMetric(id: string, perCase: MetricScore[], totalCases: number): MetricScore {
  const info = METRIC_INFO[id];
  const label = perCase[0]?.label ?? info?.label ?? id;
  const kind = perCase[0]?.kind ?? info?.kind ?? 'heuristic';
  const scored = perCase.filter((m): m is MetricScore & { value: number } => m.value !== null);

  if (scored.length === 0) {
    const reason = perCase.find((m) => m.notApplicableReason)?.notApplicableReason;
    return {
      id,
      label,
      value: null,
      kind,
      confidence: 'low',
      explanation: info?.explanation ?? 'No description is registered for this metric id.',
      notApplicableReason: `Not computable for any of the ${totalCases} case${totalCases === 1 ? '' : 's'} in this run.${reason ? ` ${reason}` : ''}`,
      details: { casesContributing: 0, casesTotal: totalCases },
    };
  }

  const values = scored.map((m) => m.value);
  const avg = mean(values);
  const isLatency = id === 'latency_ms';
  const partial = scored.length < totalCases;
  // An average drawn from under half the cases says more about coverage than
  // about quality, so it is reported at low confidence whatever the individual
  // cases claimed.
  const confidence: MetricConfidence =
    scored.length * 2 < totalCases ? 'low' : lowestConfidence(scored);

  const coverageNote = partial
    ? ` The other ${totalCases - scored.length} case${totalCases - scored.length === 1 ? ' reported' : 's reported'} "not applicable" and ${totalCases - scored.length === 1 ? 'is' : 'are'} excluded from this average — it is an average over ${scored.length} case${scored.length === 1 ? '' : 's'}, not ${totalCases}.`
    : '';

  return {
    id,
    label,
    value: isLatency ? Math.round(avg) : avg,
    kind,
    confidence,
    explanation: `Mean over the ${scored.length} of ${totalCases} case${totalCases === 1 ? '' : 's'} where this metric could be computed.${coverageNote} ${info?.explanation ?? ''}`.trim(),
    details: {
      casesContributing: scored.length,
      casesTotal: totalCases,
      casesNotApplicable: totalCases - scored.length,
      min: isLatency ? Math.round(Math.min(...values)) : Math.min(...values),
      max: isLatency ? Math.round(Math.max(...values)) : Math.max(...values),
      median: isLatency ? Math.round(median(values)) : median(values),
    },
  };
}

function buildConfigSummary(
  experiment: Experiment,
  caseCount: number,
  judgeRan: boolean,
): Record<string, string | number | boolean> {
  const { chunking, retrieval, providers } = experiment.config;
  return {
    strategy: chunking.strategy,
    chunkSize: chunking.chunkSize,
    chunkOverlap: chunking.chunkOverlap,
    unit: chunking.unit,
    mode: retrieval.mode,
    // Alias: the comparison UI reads `retrievalMode` / `reranking`. Aliases are
    // excluded from `differingConfigKeys` so they never double-report a change.
    retrievalMode: retrieval.mode,
    topK: retrieval.topK,
    similarityThreshold: retrieval.similarityThreshold,
    rerankEnabled: retrieval.rerankEnabled,
    reranking: retrieval.rerankEnabled,
    metadataFilterEnabled: retrieval.metadataFilterEnabled,
    embeddingProvider: providers.embedding,
    vectorStore: providers.vectorStore,
    llmProvider: providers.llm,
    reranker: retrieval.rerankEnabled ? providers.reranker : 'none',
    documents: experiment.documents.length,
    documentNames: excerpt(
      experiment.documents
        .map((d) => d.name)
        .sort()
        .join(', '),
      160,
    ),
    evaluationCases: caseCount,
    llmJudge: judgeRan,
  };
}

/** Notes about what this case set can and cannot measure, raised once per run. */
function caseSetDiagnostics(cases: EvaluationCase[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  const withoutAnswer = cases.filter(
    (c) => typeof c.expectedAnswer !== 'string' || c.expectedAnswer.trim().length === 0,
  ).length;
  const withoutSources = cases.filter(
    (c) => (c.expectedSources ?? []).filter((s) => typeof s === 'string' && s.trim().length > 0).length === 0,
  ).length;

  // Evaluation cases are typed into a form. Two cases sharing an id make the
  // per-case results ambiguous to read and to key on, and nothing downstream
  // can tell them apart, so it is said here rather than discovered later.
  const seenIds = new Set<string>();
  const duplicateIds = new Set<string>();
  for (const c of cases) {
    if (seenIds.has(c.id)) duplicateIds.add(c.id);
    seenIds.add(c.id);
  }
  if (duplicateIds.size > 0) {
    out.push(
      diagnostic(
        'evaluation.duplicate_case_ids',
        'warn',
        `${duplicateIds.size} case id${duplicateIds.size === 1 ? ' is' : 's are'} used by more than one case (${[...duplicateIds].map((id) => excerpt(id, 30)).join(', ')}). Every one of them still runs and still counts towards the averages, but the per-case results cannot be told apart by id.`,
        'evaluate',
        { duplicateIds: [...duplicateIds].slice(0, 10) },
      ),
    );
  }

  if (withoutAnswer > 0) {
    out.push(
      diagnostic(
        'evaluation.cases_without_expected_answer',
        'info',
        `${withoutAnswer} of ${cases.length} cases have no expected answer, so context recall is not measurable for them and answer relevance falls back to question overlap at low confidence.`,
        'evaluate',
        { withoutExpectedAnswer: withoutAnswer, total: cases.length },
      ),
    );
  }
  if (withoutSources > 0) {
    out.push(
      diagnostic(
        'evaluation.cases_without_expected_sources',
        'info',
        `${withoutSources} of ${cases.length} cases list no expected sources, so retrieval precision and recall report "not applicable" for them rather than 0.`,
        'evaluate',
        { withoutExpectedSources: withoutSources, total: cases.length },
      ),
    );
  }
  if (cases.length > 0 && cases.length < SMALL_EVAL_SET) {
    out.push(
      diagnostic(
        'evaluation.small_case_set',
        'warn',
        `${cases.length} case${cases.length === 1 ? '' : 's'} is a small evaluation set: one case moves every metric by ${Math.round(100 / cases.length)} percentage points, so differences smaller than that between two configurations are noise, not evidence.`,
        'evaluate',
        { cases: cases.length, pointsPerCase: Math.round(100 / cases.length) },
      ),
    );
  }
  return out;
}

export async function runEvaluation(args: EvaluationArgs): Promise<EvaluationRun> {
  const { experiment, chunks, namespace, deps, onProgress } = args;
  const startedAtMs = now();
  const startedAt = new Date().toISOString();
  const diagnostics: Diagnostic[] = [];

  // Both guards matter: `cases` is user-entered, and a case whose question is
  // missing entirely must be skipped with a diagnostic rather than throwing and
  // taking the whole run — including every case that would have succeeded — with it.
  const requested = Array.isArray(args.cases) ? args.cases : [];
  const cases = requested.filter((c) => typeof c?.question === 'string' && c.question.trim().length > 0);
  const skipped = requested.length - cases.length;
  if (skipped > 0) {
    diagnostics.push(
      diagnostic(
        'evaluation.empty_question',
        'warn',
        `${skipped} case${skipped === 1 ? '' : 's'} had an empty question and ${skipped === 1 ? 'was' : 'were'} skipped.`,
        'evaluate',
        { skipped },
      ),
    );
  }
  if (chunks.length === 0) {
    diagnostics.push(
      diagnostic(
        'evaluation.no_chunks',
        'error',
        'The experiment has no chunks, so every case will retrieve nothing. Chunk and index the documents before evaluating.',
        'evaluate',
      ),
    );
  }
  // The namespace is the experiment isolation boundary. Retrieval refuses to
  // query the vector store without one and says so per case; raised once here
  // too, because an evaluation run that silently scored every case against an
  // empty vector arm looks like a bad configuration rather than a missing id.
  if (typeof namespace !== 'string' || namespace.trim().length === 0) {
    diagnostics.push(
      diagnostic(
        'evaluation.missing_namespace',
        'error',
        'No namespace (experiment id) was supplied, so the vector store was not queried for any case — every retrieval metric below reflects that, not the configuration under test.',
        'evaluate',
      ),
    );
  }
  diagnostics.push(...caseSetDiagnostics(cases));

  const judgeRequested = args.useLlmJudge === true;
  // Optional chaining on a required field on purpose: an off-device call must
  // fail closed. If the provider is missing or malformed the judge does not run
  // — the alternative is a `TypeError` that aborts an evaluation which would
  // otherwise have produced every lexical metric.
  const judgeRuns = judgeRequested && deps.llm?.descriptor?.isExternal === true;
  if (judgeRequested && !judgeRuns) {
    diagnostics.push(
      diagnostic(
        'evaluation.judge_not_external',
        'info',
        `An LLM judge was requested but "${deps.llm?.descriptor?.label ?? 'the selected provider'}" does not run off-device, so no judge ran and no external call was made. Select an external LLM provider to enable it.`,
        'evaluate',
        { providerId: deps.llm?.descriptor?.id, providerKind: deps.llm?.descriptor?.kind },
      ),
    );
  }
  if (judgeRuns) {
    diagnostics.push(
      diagnostic(
        'evaluation.judge_enabled',
        'warn',
        `The LLM judge is enabled: each case makes one extra call to "${deps.llm.descriptor.label}", sending the question, the retrieved context, the generated answer and the case’s expected answer off this device, and is billed by that provider. Judge scores are a model’s opinion and are not reproducible across model versions.`,
        'evaluate',
        { providerId: deps.llm.descriptor.id, cases: cases.length },
      ),
    );
  }

  const caseResults: EvaluationCaseResult[] = [];
  let judged = 0;
  let judgeCallsMade = 0;

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    try {
      const t0 = now();
      const run: AnswerRun = await runAnswer({
        query: c.question,
        chunks,
        namespace,
        config: experiment.config.retrieval,
        contextTemplate: experiment.config.context,
        deps,
        llm: deps.llm,
      });
      const latency = Math.round(now() - t0);

      const metrics = computeCaseMetrics(c, run, latency);
      const caseDiagnostics: Diagnostic[] = [];

      if (judgeRuns) {
        judgeCallsMade += 1;
        const judgeResult = await llmJudgeMetrics(c, run, deps.llm);
        metrics.push(...judgeResult.metrics);
        caseDiagnostics.push(...judgeResult.diagnostics);
        // Counted whenever judge metrics exist, including ones whose value is
        // null: the external call was still made, and the run must say so.
        if (judgeResult.metrics.length > 0) judged += 1;
      }

      caseResults.push({
        caseId: c.id,
        question: c.question,
        answer: run.answer,
        run,
        metrics,
        // Retrieval's own warnings travel with the case so the evaluation view
        // can explain a bad score without re-deriving it.
        diagnostics: [...run.diagnostics, ...caseDiagnostics],
        latencyMs: latency,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      diagnostics.push(
        diagnostic(
          'evaluation.case_failed',
          'error',
          `Case "${excerpt(c.id, 40)}" failed and is excluded from every aggregate: ${excerpt(redactCredentials(message), 160)}`,
          'evaluate',
          { caseId: c.id },
        ),
      );
    }
    onProgress?.(i + 1, cases.length);
  }

  const latencies = caseResults.map((r) => r.latencyMs);
  const metricIds: string[] = [...METRIC_IDS];
  for (const r of caseResults) {
    for (const m of r.metrics) if (!metricIds.includes(m.id)) metricIds.push(m.id);
  }

  const aggregate: MetricScore[] = [];
  for (const id of metricIds) {
    const perCase = caseResults
      .map((r) => r.metrics.find((m) => m.id === id))
      .filter((m): m is MetricScore => m !== undefined);
    if (perCase.length === 0) continue;
    aggregate.push(aggregateMetric(id, perCase, caseResults.length));
  }

  const partiallyCovered = aggregate.filter(
    (m) => typeof m.details?.casesContributing === 'number' && (m.details.casesContributing as number) > 0 && (m.details.casesContributing as number) < caseResults.length,
  );
  if (partiallyCovered.length > 0) {
    diagnostics.push(
      diagnostic(
        'evaluation.partial_metric_coverage',
        'info',
        `${partiallyCovered.length} aggregate${partiallyCovered.length === 1 ? '' : 's'} average over fewer cases than the run contains (${partiallyCovered
          .map((m) => `${m.label}: ${String(m.details?.casesContributing)}/${caseResults.length}`)
          .join(', ')}). Each score’s details record how many cases contributed.`,
        'evaluate',
        { metrics: partiallyCovered.map((m) => m.id) },
      ),
    );
  }
  if (caseResults.length === 0) {
    diagnostics.push(
      diagnostic(
        'evaluation.no_cases_completed',
        'error',
        'No case completed, so this run has no metrics at all.',
        'evaluate',
      ),
    );
  }

  const usedLlmJudge = judged > 0;
  if (judgeCallsMade > 0 && judged === 0) {
    // The calls were still made and still billed, and the context still left
    // the device. A run that reported only `usedLlmJudge: false` would hide
    // that, so the attempt is recorded explicitly.
    diagnostics.push(
      diagnostic(
        'evaluation.judge_returned_nothing',
        'warn',
        `${judgeCallsMade} LLM-judge call${judgeCallsMade === 1 ? ' was' : 's were'} made to "${deps.llm.descriptor.label}" — so that data did leave this device and will be billed — but none of them produced a usable score, so this run carries the lexical metrics only.`,
        'evaluate',
        { providerId: deps.llm.descriptor.id, calls: judgeCallsMade },
      ),
    );
  }
  return {
    id: runId('eval'),
    experimentId: experiment.id,
    experimentLabel: experiment.label,
    // `llmJudge` records whether the judge *ran*, not whether it returned a
    // score: it is the flag that says an external call was made with this
    // configuration, and comparison shows it next to the rest of the settings.
    configSummary: buildConfigSummary(experiment, caseResults.length, judgeCallsMade > 0),
    caseResults,
    aggregate,
    startedAt,
    finishedAt: new Date().toISOString(),
    totalLatencyMs: Math.round(now() - startedAtMs),
    medianLatencyMs: Math.round(median(latencies)),
    usedLlmJudge,
    diagnostics,
  };
}
