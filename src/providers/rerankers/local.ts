import type { RerankInput, RerankResult, Reranker, ProviderDescriptor } from '@/core/types';
import { progressCallbackFor } from '@/providers/model-progress';

/**
 * A real cross-encoder reranker, on-device.
 *
 * This is the piece the demo reranker can only imitate. A bi-encoder (the
 * embedding step) encodes the query and the chunk *separately* and compares two
 * fixed vectors, so it can never notice that a chunk answers this particular
 * question. A cross-encoder reads query and chunk together in one forward pass
 * and scores the pair directly, which is why reranking is where production RAG
 * recovers most of the precision the first-stage search loses.
 *
 * ms-marco-MiniLM-L-6-v2 is the standard baseline for exactly this job: trained
 * on MS MARCO passage ranking, small enough to run in a browser tab, and the
 * model most production stacks measure themselves against before paying for a
 * hosted reranker.
 */

export const LOCAL_RERANKER_ID = 'local-ms-marco-minilm-l6';

const PACKAGE_NAME = '@huggingface/transformers';
const MODEL_ID = 'Xenova/ms-marco-MiniLM-L-6-v2';
const INSTALL_HINT = `npm install ${PACKAGE_NAME}`;

/** Pairs scored per forward pass. Bounded so a large candidate set cannot stall the tab. */
const BATCH_SIZE = 8;

const LOCAL_RERANKER_NOTES =
  'ms-marco-MiniLM-L-6-v2 cross-encoder running on this device via transformers.js. Reads the query and each chunk together and scores the pair, so unlike the embedding step it can tell that a passage answers this specific question rather than merely covering the same topic. Trained on English web-search passages: it transfers imperfectly to other domains and languages, and it is a 2021 model. First use downloads roughly 23 MB of quantized weights, after which no text leaves the device.';

interface ClassifierOutput {
  label?: unknown;
  score?: unknown;
}

type Classifier = (
  pairs: { text: string; text_pair: string }[],
  options?: Record<string, unknown>,
) => Promise<ClassifierOutput[] | ClassifierOutput>;

interface TransformersModule {
  pipeline: (
    task: 'text-classification',
    model: string,
    options?: Record<string, unknown>,
  ) => Promise<Classifier>;
}

export type LocalRerankerLoadState = 'unknown' | 'ready' | 'missing';

let loadState: LocalRerankerLoadState = 'unknown';
let modulePromise: Promise<TransformersModule | null> | null = null;
let classifierPromise: Promise<Classifier> | null = null;

function missingPackageError(): Error {
  return new Error(
    `The on-device reranker needs the optional package '${PACKAGE_NAME}', which is not installed. ` +
      `Run \`${INSTALL_HINT}\` and restart the server, or choose the demo reranker.`,
  );
}

async function loadTransformers(): Promise<TransformersModule | null> {
  if (!modulePromise) {
    modulePromise = (async () => {
      try {
        const mod = (await import('@huggingface/transformers')) as unknown as Partial<TransformersModule> | undefined;
        if (!mod || typeof mod.pipeline !== 'function') {
          loadState = 'missing';
          return null;
        }
        loadState = 'ready';
        return { pipeline: mod.pipeline };
      } catch {
        loadState = 'missing';
        return null;
      }
    })();
  }
  return modulePromise;
}

async function getClassifier(): Promise<Classifier> {
  const mod = await loadTransformers();
  if (!mod) throw missingPackageError();

  if (!classifierPromise) {
    classifierPromise = (async () => {
      try {
        return await mod.pipeline('text-classification', MODEL_ID, {
          dtype: 'q8',
          progress_callback: progressCallbackFor('Cross-encoder reranker'),
        });
      } catch (e) {
        classifierPromise = null;
        const reason = e instanceof Error ? e.message : 'unknown error';
        throw new Error(`Could not load the local ${MODEL_ID} reranker: ${reason}`);
      }
    })();
  }
  return classifierPromise;
}

export function localRerankerLoadState(): LocalRerankerLoadState {
  return loadState;
}

export function describeLocalReranker(): ProviderDescriptor {

  const base = {
    id: LOCAL_RERANKER_ID,
    label: 'Cross-encoder (ms-marco-MiniLM)',
    kind: 'local' as const,
    isExternal: false,
    notes: LOCAL_RERANKER_NOTES,
  };
  // Optimistic while untried. Probing eagerly would import a 3.5 MB chunk on
  // every page load purely to answer a boolean, for a provider most sessions
  // never select. A genuine load failure surfaces at call time with a
  // specific message, which is more useful than a greyed-out option anyway.
  if (loadState !== 'missing') return { ...base, available: true };
  return {
    ...base,
    available: false,
    unavailableReason:
      loadState === 'missing'
        ? `Optional package '${PACKAGE_NAME}' is not installed. Run \`${INSTALL_HINT}\` and restart.`
        : `Optional package '${PACKAGE_NAME}' has not been detected yet; RAGLab re-checks on the next provider listing.`,
  };
}

/**
 * The model emits a single relevance logit. Its range is unbounded and its
 * absolute value means nothing across queries, so it is squashed to 0..1 for
 * display — the *ordering* is the product, not the number.
 */
const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

function scoreOf(raw: ClassifierOutput | undefined): number {
  const score = typeof raw?.score === 'number' ? raw.score : 0;
  // A pipeline configured with a sigmoid head already returns 0..1; a raw logit
  // does not. Squash only when the value is outside the probability range.
  return score >= 0 && score <= 1 ? score : sigmoid(score);
}

export class LocalReranker implements Reranker {
  readonly descriptor: ProviderDescriptor = describeLocalReranker();

  async rerank(input: RerankInput): Promise<RerankResult[]> {
    const candidates = input.candidates ?? [];
    if (candidates.length === 0) return [];

    const classify = await getClassifier();
    const scores: number[] = [];

    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      const batch = candidates.slice(i, i + BATCH_SIZE);
      const out = await classify(
        batch.map((c) => ({ text: input.query, text_pair: c.text })),
        { top_k: 1 },
      );
      const rows = Array.isArray(out) ? out : [out];
      batch.forEach((_, j) => scores.push(scoreOf(rows[j])));
    }

    const ranked = candidates
      .map((candidate, index) => ({
        id: candidate.id,
        previousRank: index + 1,
        score: scores[index] ?? 0,
      }))
      // Ties break on the first-stage order, so the result is deterministic
      // even though the model is not a pure function of the text alone.
      .sort((a, b) => b.score - a.score || a.previousRank - b.previousRank);

    const limit = Math.max(0, Math.min(input.topN ?? ranked.length, ranked.length));

    return ranked.slice(0, limit).map((entry, index) => {
      const moved = entry.previousRank - (index + 1);
      return {
        id: entry.id,
        rerankScore: Number(entry.score.toFixed(4)),
        previousRank: entry.previousRank,
        newRank: index + 1,
        rationale:
          `cross-encoder relevance ${entry.score.toFixed(3)} for this query–passage pair` +
          (moved === 0 ? '; rank unchanged' : `; moved ${moved > 0 ? 'up' : 'down'} ${Math.abs(moved)}`),
      };
    });
  }
}

export const localReranker = new LocalReranker();
