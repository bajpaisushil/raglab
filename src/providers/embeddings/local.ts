import type { EmbeddingProvider, ProviderDescriptor } from '@/core/types';
import { l2Normalize } from '@/core/util/vector';
import { progressCallbackFor } from '@/providers/model-progress';

export const LOCAL_EMBEDDING_ID = 'local-all-minilm-l6-v2';
export const LOCAL_EMBEDDING_DIMENSIONS = 384;

const PACKAGE_NAME = '@huggingface/transformers';
const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
const INSTALL_HINT = `npm install ${PACKAGE_NAME}`;
/** Model weights are fetched once and cached; batches stay small to bound RAM. */
const BATCH_SIZE = 16;

const LOCAL_EMBEDDING_NOTES =
  'all-MiniLM-L6-v2 sentence embeddings (384 dims) computed on this device via transformers.js. Real semantic similarity, unlike the demo embedder, but a small 2021 model — weaker than the hosted ones. Text longer than the model context window is truncated by the tokenizer, so only the start of a very long chunk is represented. Requires the optional @huggingface/transformers package; the first run downloads the quantized weights (~23 MB) from the Hugging Face CDN, after which no document text ever leaves the device.';

// ---------------------------------------------------------------------------
// Optional dependency loading
// ---------------------------------------------------------------------------

/**
 * Optional fields, because this shape comes from an untyped dynamic import:
 * the compiler cannot check it, so the code must.
 */
interface TensorLike {
  data?: ArrayLike<number>;
  dims?: number[];
}

type FeatureExtractor = (
  texts: string[],
  options: { pooling: 'mean'; normalize: boolean },
) => Promise<TensorLike>;

interface TransformersModule {
  pipeline: (
    task: 'feature-extraction',
    model: string,
    options?: Record<string, unknown>,
  ) => Promise<FeatureExtractor>;
}

export type LocalEmbeddingLoadState = 'unknown' | 'ready' | 'missing';

let loadState: LocalEmbeddingLoadState = 'unknown';
let modulePromise: Promise<TransformersModule | null> | null = null;
let extractorPromise: Promise<FeatureExtractor> | null = null;

function missingPackageError(): Error {
  return new Error(
    `On-device embeddings need the optional package '${PACKAGE_NAME}', which is not installed. ` +
      `Run \`${INSTALL_HINT}\` and restart the server, or keep using the demo embedder.`,
  );
}

/**
 * A literal specifier, and no bundler-ignore comments, on purpose.
 *
 * Both were right while this package was genuinely absent from `package.json`:
 * a literal would have failed to typecheck and the bundler would have tried to
 * include something that was not there. Now that it is a declared dependency
 * they are actively wrong — a variable specifier cannot be statically analysed,
 * and an ignored import leaves the bare name `@huggingface/transformers` in the
 * browser, which has no import map and cannot resolve it. The result was a
 * provider that reported itself available from Node and then failed in the tab.
 *
 * Resolved normally, the package's `exports` map hands Node the `.node` build
 * and the browser `dist/transformers.web.js`, and the dynamic import keeps it
 * in its own chunk so the weights-capable bundle only loads when used.
 */
async function loadTransformers(): Promise<TransformersModule | null> {
  if (!modulePromise) {
    modulePromise = (async () => {
      try {
        const mod = (await import('@huggingface/transformers')) as unknown as
          | Partial<TransformersModule>
          | undefined;
        if (!mod || typeof mod.pipeline !== 'function') {
          loadState = 'missing';
          return null;
        }
        loadState = 'ready';
        return { pipeline: mod.pipeline };
      } catch {
        // A missing optional dependency must never break provider listing or
        // the rest of the app; it only makes this one provider unavailable.
        loadState = 'missing';
        return null;
      }
    })();
  }
  return modulePromise;
}

/** Cached across calls — loading the model is the expensive part, not embedding. */
async function getExtractor(): Promise<FeatureExtractor> {
  // Checked outside the cache so a missing package never freezes a rejected
  // promise in place of the extractor.
  const mod = await loadTransformers();
  if (!mod) throw missingPackageError();

  if (!extractorPromise) {
    extractorPromise = (async () => {
      try {
        return await mod.pipeline('feature-extraction', MODEL_ID, {
          dtype: 'q8',
          progress_callback: progressCallbackFor('all-MiniLM-L6-v2'),
        });
      } catch (e) {
        // Reset so a transient download failure can be retried on the next call.
        extractorPromise = null;
        const reason = e instanceof Error ? e.message : 'unknown error';
        throw new Error(`Could not load the local ${MODEL_ID} model: ${reason}`);
      }
    })();
  }
  return extractorPromise;
}

export function localEmbeddingLoadState(): LocalEmbeddingLoadState {
  return loadState;
}

/**
 * Availability can only be known asynchronously, but provider listing is
 * synchronous, so the first listing reports the last-known state and kicks off
 * a probe that makes every later listing accurate.
 */
export function describeLocalEmbedding(): ProviderDescriptor {

  const base = {
    id: LOCAL_EMBEDDING_ID,
    label: 'Local MiniLM (transformers.js)',
    kind: 'local' as const,
    isExternal: false,
    notes: LOCAL_EMBEDDING_NOTES,
  };

  // Optimistic while untried. Probing eagerly would import a 3.5 MB chunk on
  // every page load purely to answer a boolean, for a provider most sessions
  // never select. A genuine load failure surfaces at call time with a
  // specific message, which is more useful than a greyed-out option anyway.
  if (loadState !== 'missing') return { ...base, available: true };

  const reason =
    loadState === 'missing'
      ? `Optional package '${PACKAGE_NAME}' is not installed. Run \`${INSTALL_HINT}\` and restart to enable on-device MiniLM embeddings.`
      : `Optional package '${PACKAGE_NAME}' has not been detected yet. If it is not installed, run \`${INSTALL_HINT}\`; RAGLab re-checks on the next provider listing.`;
  return { ...base, available: false, unavailableReason: reason };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * Converts the pooled tensor into one row per input.
 *
 * The shape is checked rather than assumed. With `pooling: 'mean'` the tensor
 * is `[rows, hidden]`; if a version ever returned the un-pooled
 * `[rows, tokens, hidden]` instead, taking the first `rows * hidden` values
 * would hand back token vectors from the first input for every input — wrong,
 * and silently so. An exact element count plus a leading-dimension check is
 * what rules that out.
 */
function rowsFrom(tensor: TensorLike, expectedRows: number): number[][] {
  const flat = Array.from(tensor.data ?? [], Number);
  const dims = Array.isArray(tensor.dims) ? tensor.dims : [];

  if (dims.length !== 2 || dims[0] !== expectedRows) {
    throw new Error(
      `The local embedding model returned a tensor of shape [${dims.join(', ')}] for ${expectedRows} inputs; expected [${expectedRows}, ${LOCAL_EMBEDDING_DIMENSIONS}].`,
    );
  }
  const width = dims[1];
  if (!Number.isInteger(width) || width !== LOCAL_EMBEDDING_DIMENSIONS) {
    throw new Error(
      `The local embedding model returned ${width}-dimensional vectors, but this provider advertises ${LOCAL_EMBEDDING_DIMENSIONS}. Mixing widths would corrupt the vector store.`,
    );
  }
  if (flat.length !== expectedRows * width) {
    throw new Error(
      `The local embedding model returned ${flat.length} values for ${expectedRows} inputs of width ${width}.`,
    );
  }

  const rows: number[][] = [];
  for (let i = 0; i < expectedRows; i += 1) {
    const row = flat.slice(i * width, (i + 1) * width);
    if (!row.every(Number.isFinite)) {
      throw new Error(`The local embedding model returned a non-finite value in row ${i} of the batch.`);
    }
    // Re-normalized defensively: the pipeline is asked to normalize, but a
    // model variant that ignores the flag would silently break cosine scores.
    rows.push(l2Normalize(row));
  }
  return rows;
}

export class LocalEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = LOCAL_EMBEDDING_DIMENSIONS;

  get descriptor(): ProviderDescriptor {
    return describeLocalEmbedding();
  }

  async embed(text: string): Promise<number[]> {
    const [vector] = await this.embedBatch([text]);
    return vector;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = new Array<number[]>(texts.length);

    // Blank input is answered locally with a zero vector. Handing the model a
    // space instead would return a real direction for text with no content,
    // which then competes for retrieval slots against every query; zero scores
    // 0 against everything, which is the honest answer.
    const sendable: { index: number; text: string }[] = [];
    texts.forEach((text, index) => {
      if (text.trim().length === 0) out[index] = new Array<number>(this.dimensions).fill(0);
      else sendable.push({ index, text });
    });
    if (sendable.length === 0) return out;

    const extractor = await getExtractor();
    for (let i = 0; i < sendable.length; i += BATCH_SIZE) {
      const batch = sendable.slice(i, i + BATCH_SIZE);
      const tensor = await extractor(
        batch.map((item) => item.text),
        { pooling: 'mean', normalize: true },
      );
      const rows = rowsFrom(tensor, batch.length);
      batch.forEach((item, j) => {
        out[item.index] = rows[j];
      });
    }
    return out;
  }
}

export function createLocalEmbeddingProvider(): LocalEmbeddingProvider {
  return new LocalEmbeddingProvider();
}
