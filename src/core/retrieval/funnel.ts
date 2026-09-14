import type { FunnelStage, FunnelStageId, RetrievalFunnel } from '@/core/types';

/**
 * The retrieval funnel.
 *
 * Every stage of retrieval is a place where the right chunk can be lost, and
 * the usual failure mode — "the answer was wrong and nobody knows which step
 * dropped the evidence" — is a reporting failure, not an algorithmic one. The
 * funnel therefore reports every stage, including the ones that did not run:
 * a stage that is switched off is itself an explanation.
 */

export interface FunnelStageInput {
  id: FunnelStageId;
  /** Candidates remaining after this stage. Ignored when `applied` is false. */
  count: number;
  applied: boolean;
  /**
   * Short explanation of what this stage did, e.g. `department = HR`. Honoured
   * for inactive stages too, so a stage can say *why* it did not run ("not
   * applicable in keyword mode") instead of being described as switched off.
   */
  detail: string;
  /** Overrides the default label — the search stage renames itself per mode. */
  label?: string;
}

/** Frozen: it is module-level shared state, and a caller that sorted or spliced it would reorder every funnel in the session. */
export const FUNNEL_STAGE_ORDER: readonly FunnelStageId[] = Object.freeze([
  'total',
  'metadataFilter',
  'vectorSearch',
  'threshold',
  'rerank',
  'context',
] as const);

const DEFAULT_LABELS: Record<FunnelStageId, string> = {
  total: 'Chunks indexed',
  metadataFilter: 'After metadata filter',
  vectorSearch: 'Retrieved',
  threshold: 'Above threshold',
  rerank: 'After reranking',
  context: 'In the LLM context',
};

const DEFAULT_INACTIVE_DETAIL: Record<FunnelStageId, string> = {
  total: 'every chunk in the experiment',
  metadataFilter: 'disabled — every chunk is a candidate',
  vectorSearch: 'no search ran',
  threshold: 'disabled — no candidate was dropped for its score',
  rerank: 'disabled — the retrieval order was kept',
  context: 'no context was assembled',
};

const safeCount = (value: number): number =>
  Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/**
 * Builds the funnel, deriving each stage's removed-count from the stage before
 * it so the numbers can never disagree with each other.
 *
 * Stages absent from `stages` are emitted as inactive pass-throughs rather than
 * omitted, so the UI always renders the same six rows in the same order and a
 * missing row never has to be interpreted.
 */
export function buildFunnel(stages: FunnelStageInput[]): RetrievalFunnel {
  const byId = new Map<FunnelStageId, FunnelStageInput>();
  for (const stage of Array.isArray(stages) ? stages : []) {
    if (stage && FUNNEL_STAGE_ORDER.includes(stage.id)) byId.set(stage.id, stage);
  }

  const out: FunnelStage[] = [];
  let previous: number | null = null;

  for (const id of FUNNEL_STAGE_ORDER) {
    const input = byId.get(id);
    const applied = Boolean(input?.applied);
    const carried: number = previous ?? safeCount(input?.count ?? 0);

    // An inactive stage removes nothing by definition, so it carries the
    // previous count forward rather than reporting a count of its own. That
    // keeps the bar chart monotonic and stops a disabled stage from looking
    // like it deleted every candidate.
    const count: number = applied ? safeCount(input?.count ?? 0) : carried;
    const removed = applied && previous !== null ? Math.max(0, previous - count) : 0;
    const detail = input?.detail?.trim() ?? '';

    out.push({
      id,
      label: input?.label?.trim() || DEFAULT_LABELS[id],
      count,
      removed,
      applied,
      detail: applied ? detail : detail || DEFAULT_INACTIVE_DETAIL[id],
    });
    previous = count;
  }

  const total = out.find((s) => s.id === 'total');
  const context = out.find((s) => s.id === 'context');
  return {
    stages: out,
    totalChunks: total?.count ?? 0,
    finalContextChunks: context?.count ?? 0,
  };
}
