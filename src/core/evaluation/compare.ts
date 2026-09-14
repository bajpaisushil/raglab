import type { ComparisonReport, ComparisonRow, EvaluationRun, MetricKind } from '@/core/types';
import { METRIC_IDS, METRIC_INFO } from './metrics';

/**
 * Comparison between evaluation runs.
 *
 * The table itself is arithmetic. The value of this module is in `notes`:
 * reading a two-point difference on a five-case evaluation set as an
 * improvement is the single most common mistake in RAG work, and the second
 * most common is comparing two runs that were not actually comparable —
 * different documents, different case sets, a different model. Both are
 * invisible in a bar chart, so they are stated in words.
 */

/**
 * `configSummary` keys that exist only so the comparison UI can read a friendly
 * name. They mirror another key exactly, so they are excluded from
 * `differingConfigKeys` — otherwise one changed setting would be reported twice.
 */
export const CONFIG_SUMMARY_ALIASES: Record<string, string> = {
  retrievalMode: 'mode',
  reranking: 'rerankEnabled',
};

/** Below this many cases, per-case noise dominates any difference between runs. */
export const SMALL_EVAL_SET = 10;

/**
 * Score difference (in percentage points) that a small evaluation set cannot
 * resolve. On a nine-case set one case is worth eleven points, so anything
 * under ten is inside the resolution of the instrument.
 */
export const NOISE_POINTS = 10;

/** Keys that describe the data or the harness rather than the configuration under test. */
const NON_CONFIG_KEYS = new Set(['documents', 'documentNames', 'evaluationCases', 'llmJudge']);

const EPSILON = 1e-9;

function orderedMetricIds(runs: EvaluationRun[]): string[] {
  const present = new Set<string>();
  for (const run of runs) for (const m of run.aggregate) present.add(m.id);
  const ordered = METRIC_IDS.filter((id) => present.has(id));
  for (const run of runs) {
    for (const m of run.aggregate) if (!ordered.includes(m.id)) ordered.push(m.id);
  }
  return ordered;
}

/**
 * Best run for one metric, or null when the answer would be misleading: fewer
 * than two runs carry a value (nothing to win against) or the best value is
 * shared (a tie is not a winner).
 */
function bestRunFor(values: Record<string, number | null>, lowerIsBetter: boolean): string | null {
  const entries = Object.entries(values).filter((e): e is [string, number] => e[1] !== null);
  if (entries.length < 2) return null;
  let best = entries[0];
  for (const entry of entries) {
    const better = lowerIsBetter ? entry[1] < best[1] - EPSILON : entry[1] > best[1] + EPSILON;
    if (better) best = entry;
  }
  const tied = entries.filter((e) => Math.abs(e[1] - best[1]) <= EPSILON);
  return tied.length > 1 ? null : best[0];
}

function contributingCases(run: EvaluationRun, metricId: string): number | null {
  const detail = run.aggregate.find((m) => m.id === metricId)?.details?.casesContributing;
  return typeof detail === 'number' ? detail : null;
}

/**
 * Own-property test. `key in CONFIG_SUMMARY_ALIASES` would also answer true for
 * `toString`, `constructor` and every other `Object.prototype` member, which
 * would silently drop a config key by that name from `differingConfigKeys`.
 */
const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

function uniqueValues(runs: EvaluationRun[], key: string): string[] {
  const seen: string[] = [];
  for (const run of runs) {
    const v = hasOwn(run.configSummary, key) ? run.configSummary[key] : undefined;
    const s = v === undefined ? '—' : String(v);
    if (!seen.includes(s)) seen.push(s);
  }
  return seen;
}

/**
 * A display name per run id, disambiguated when two runs share a label.
 *
 * Re-running the same experiment after changing a setting is the core RAGLab
 * workflow, and both runs then carry the identical `experimentLabel` — a note
 * reading "unavailable for Demo experiment, Demo experiment" names neither.
 */
function runNames(runs: EvaluationRun[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const run of runs) counts.set(run.experimentLabel, (counts.get(run.experimentLabel) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const run of runs) {
    out.set(run.id, (counts.get(run.experimentLabel) ?? 0) > 1 ? `${run.experimentLabel} (${run.id})` : run.experimentLabel);
  }
  return out;
}

export function compareRuns(runs: EvaluationRun[]): ComparisonReport {
  // Comparing a run with itself produces a guaranteed tie on every row, which
  // reads as "no difference" rather than "you selected the same run twice".
  const unique: EvaluationRun[] = [];
  for (const run of Array.isArray(runs) ? runs : []) {
    if (run && !unique.some((r) => r.id === run.id)) unique.push(run);
  }

  const meta = unique.map((r) => ({
    id: r.id,
    experimentId: r.experimentId,
    label: r.experimentLabel,
    // Copied, not aliased: a run is the immutable record of what happened, and
    // the report must not hand out a live reference to edit it through.
    configSummary: { ...r.configSummary },
  }));

  const rows: ComparisonRow[] = orderedMetricIds(unique).map((id) => {
    const info = METRIC_INFO[id];
    const sample = unique.map((r) => r.aggregate.find((m) => m.id === id)).find((m) => m !== undefined);
    const kind: MetricKind = info?.kind ?? sample?.kind ?? 'heuristic';
    const lowerIsBetter = info?.lowerIsBetter ?? false;
    const values: Record<string, number | null> = {};
    for (const run of unique) values[run.id] = run.aggregate.find((m) => m.id === id)?.value ?? null;
    return {
      metricId: id,
      label: info?.label ?? sample?.label ?? id,
      kind,
      values,
      bestRunId: bestRunFor(values, lowerIsBetter),
      lowerIsBetter,
    };
  });

  const differingConfigKeys: string[] = [];
  if (unique.length >= 2) {
    const keys: string[] = [];
    for (const run of unique) {
      for (const key of Object.keys(run.configSummary)) if (!keys.includes(key)) keys.push(key);
    }
    for (const key of keys) {
      if (hasOwn(CONFIG_SUMMARY_ALIASES, key)) continue;
      if (uniqueValues(unique, key).length > 1) differingConfigKeys.push(key);
    }
  }

  return {
    runs: meta,
    rows,
    differingConfigKeys,
    notes: buildNotes(unique, rows, differingConfigKeys),
  };
}

function buildNotes(runs: EvaluationRun[], rows: ComparisonRow[], differingConfigKeys: string[]): string[] {
  const notes: string[] = [];
  const push = (note: string): void => {
    if (!notes.includes(note)) notes.push(note);
  };
  const names = runNames(runs);
  const name = (run: EvaluationRun): string => names.get(run.id) ?? run.experimentLabel;

  if (runs.length === 0) return notes;
  if (runs.length === 1) {
    push(
      `Only one run is selected, so nothing is being compared. Clone the experiment, change one setting, run the same ${runs[0].caseResults.length} case${runs[0].caseResults.length === 1 ? '' : 's'} again, and select both runs.`,
    );
    return notes;
  }

  // --- validity: are these runs comparable at all? ---------------------------
  const documentSets = uniqueValues(runs, 'documentNames');
  const documentCounts = uniqueValues(runs, 'documents');
  if (documentSets.length > 1 || documentCounts.length > 1) {
    // `documentNames` is a truncated excerpt, so two different corpora can
    // share one: fall back to naming the counts rather than printing the same
    // string twice as though it were a difference.
    const corpusDetail =
      documentSets.length > 1 ? documentSets.join(' vs ') : `${documentCounts.join(' vs ')} documents`;
    push(
      `These runs did not use the same documents (${corpusDetail}). Every metric below then reflects a different corpus as much as a different configuration, so the comparison is not valid — re-run both configurations over the same documents before reading anything into the numbers.`,
    );
  }

  const caseCounts = [...new Set(runs.map((r) => r.caseResults.length))];
  if (caseCounts.length > 1) {
    push(
      `The runs completed a different number of evaluation cases (${runs
        .map((r) => `${name(r)}: ${r.caseResults.length}`)
        .join(', ')}). Averages taken over different case sets are not comparable; check the run diagnostics for cases that failed or were skipped.`,
    );
  }

  const emptyRuns = runs.filter((r) => r.caseResults.length === 0);
  if (emptyRuns.length > 0) {
    push(
      `${emptyRuns.map(name).join(', ')} completed no evaluation cases at all, so ${emptyRuns.length === 1 ? 'it contributes' : 'they contribute'} nothing to any row below — this is not a comparison against a zero score, it is a comparison against nothing. The run diagnostics say whether the cases failed or were skipped.`,
    );
  }

  const llmProviders = uniqueValues(runs, 'llmProvider');
  const embeddingProviders = uniqueValues(runs, 'embeddingProvider');
  if (llmProviders.length > 1 || embeddingProviders.length > 1) {
    push(
      `The runs used different providers (${llmProviders.length > 1 ? `LLM: ${llmProviders.join(' vs ')}` : ''}${llmProviders.length > 1 && embeddingProviders.length > 1 ? '; ' : ''}${embeddingProviders.length > 1 ? `embedding: ${embeddingProviders.join(' vs ')}` : ''}). A provider change moves answer and retrieval metrics on its own, and external models are not deterministic, so differences here are not attributable to the chunking or retrieval settings.`,
    );
  }

  // --- coverage: is the metric present, and over how many cases? -------------
  if (rows.length === 0) {
    push(
      'None of these runs reported a single metric, so the table below is empty and there is nothing to compare. Each run’s diagnostics say why — usually no case completed, or the experiment had not been chunked and indexed.',
    );
  }

  const missingSomewhere = rows.filter((row) => {
    const vals = Object.values(row.values);
    return vals.some((v) => v === null) && vals.some((v) => v !== null);
  });
  // Grouped by *which* runs are missing the metric: eight metrics absent from
  // the same run is one fact, and eight separate notes saying it would bury the
  // notes that are not about coverage.
  const missingByRunSet = new Map<string, { absent: string[]; metrics: string[] }>();
  for (const row of missingSomewhere) {
    const absentRuns = runs.filter((r) => row.values[r.id] === null);
    const key = absentRuns.map((r) => r.id).join('|');
    const entry = missingByRunSet.get(key);
    if (entry) entry.metrics.push(row.label);
    else missingByRunSet.set(key, { absent: absentRuns.map(name), metrics: [row.label] });
  }
  missingByRunSet.forEach(({ absent, metrics }) => {
    push(
      `${metrics.join(', ')} ${metrics.length === 1 ? 'is' : 'are'} unavailable for ${absent.join(', ')} (the cases there had nothing to measure ${metrics.length === 1 ? 'it' : 'them'} against), so ${metrics.length === 1 ? 'that column compares' : 'those columns compare'} only the runs that have a value.`,
    );
  });

  const missingEverywhere = rows.filter((row) => Object.values(row.values).every((v) => v === null));
  if (missingEverywhere.length > 0) {
    push(
      `${missingEverywhere.map((r) => r.label).join(', ')} could not be computed in any run. Adding expected answers and expected sources to the evaluation cases is what makes those metrics measurable — they report nothing rather than a misleading zero.`,
    );
  }

  for (const row of rows) {
    const counts = runs.map((r) => contributingCases(r, row.metricId)).filter((n): n is number => n !== null);
    if (counts.length === runs.length && new Set(counts).size > 1) {
      push(
        `${row.label} is averaged over a different number of cases in each run (${runs
          .map((r) => `${name(r)}: ${String(contributingCases(r, row.metricId))}`)
          .join(', ')}). Those averages describe different subsets of the case set and should not be read as a like-for-like difference.`,
      );
    }
  }

  // --- resolution: is the difference bigger than the noise floor? ------------
  // A run that completed nothing has no resolution to speak of; its own note
  // above says so, and folding its 0 into the minimum would claim the whole
  // comparison is unresolvable rather than that one run is empty.
  const casesPerRun = runs.map((r) => r.caseResults.length).filter((n) => n > 0);
  const minCases = casesPerRun.length > 0 ? Math.min(...casesPerRun) : 0;
  const scoreRows = rows.filter((row) => row.metricId !== 'latency_ms' && row.kind !== 'llm-judge');
  // A row is only *comparable* when at least two runs put a number in it;
  // otherwise its spread is 0 because there is nothing to subtract, which is
  // not the same as "this metric did not move".
  const comparable = scoreRows.filter(
    (row) => Object.values(row.values).filter((v) => v !== null).length >= 2,
  );
  const spreads = new Map<string, number>();
  for (const row of comparable) {
    const vals = Object.values(row.values).filter((v): v is number => v !== null);
    spreads.set(row.metricId, Math.max(...vals) - Math.min(...vals));
  }
  const spread = (row: ComparisonRow): number => spreads.get(row.metricId) ?? 0;

  if (minCases > 0 && minCases < SMALL_EVAL_SET) {
    const pointsPerCase = Math.round(100 / minCases);
    const withinNoise = comparable.filter((row) => spread(row) > EPSILON && spread(row) * 100 < NOISE_POINTS);
    push(
      `With ${minCases} case${minCases === 1 ? '' : 's'} per run, a single case is worth ${pointsPerCase} percentage points of every score. Differences under about ${NOISE_POINTS} points are inside the resolution of this evaluation set and are not evidence of an improvement${
        withinNoise.length > 0
          ? `: ${withinNoise
              .map((row) => `${row.label} (${Math.round(spread(row) * 100)} pt)`)
              .join(', ')} should be read as unchanged`
          : ''
      }. To resolve a change that small, add cases.`,
    );
  }

  if (comparable.length === 0 && scoreRows.length > 0) {
    push(
      `No score metric has a value in two or more of these runs, so nothing in the table is actually being compared. Give the evaluation cases expected answers and expected sources, and run the same case set on every configuration, before reading a winner out of this.`,
    );
  } else if (comparable.length > 0) {
    const moved = comparable.filter((row) => spread(row) * 100 >= NOISE_POINTS);
    if (moved.length === 0) {
      push(
        `No score metric differs by ${NOISE_POINTS} points or more between these runs. The honest reading is that the change you made did not move measurable quality on this case set — which is a result, not a failure to find one.`,
      );
    }
  }

  const latencyRow = rows.find((row) => row.metricId === 'latency_ms');
  if (latencyRow && Object.values(latencyRow.values).filter((v) => v !== null).length >= 2) {
    push(
      'Latency is wall-clock time on this machine with these providers, measured once per case. Treat small differences as scheduling noise, and remember that a local demo provider says nothing about production latency with a real embedding model and a hosted LLM.',
    );
  }

  if (runs.some((r) => r.usedLlmJudge)) {
    push(
      `${runs.filter((r) => r.usedLlmJudge).length} of these runs include LLM-judge scores. Those are a model’s opinion, produced by one call per case with no ensembling: they are not reproducible across reruns or model versions, so a judge difference between two runs is weaker evidence than any of the lexical metrics above.`,
    );
  }

  // --- attribution: can a difference be pinned on anything? ------------------
  const substantive = differingConfigKeys.filter((k) => !NON_CONFIG_KEYS.has(k));
  if (substantive.length === 0) {
    push(
      'These runs used identical configurations, so any difference between them is run-to-run variation (or a non-deterministic provider), not the effect of a setting.',
    );
  } else if (substantive.length > 1) {
    push(
      `${substantive.length} settings differ at once (${substantive.join(', ')}), so no metric change can be attributed to any single one of them. Change one setting per clone if you want to know which one is responsible.`,
    );
  }

  return notes;
}
