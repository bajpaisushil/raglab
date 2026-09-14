import type { EmbeddingProvider, ProviderDescriptor } from '@/core/types';
import { excerpt } from '@/core/util/text';
import { EMPTY_ENV, envVarNameFor, hasKey, type ProviderEnv } from '@/providers/env';

export const GOOGLE_EMBEDDING_ID = 'google-text-embedding-004';
export const GOOGLE_EMBEDDING_DIMENSIONS = 768;

const MODEL = 'models/text-embedding-004';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/${MODEL}:batchEmbedContents`;
/** The API documents a ceiling of 100 requests per batch; 96 leaves headroom. */
const MAX_BATCH = 96;
/**
 * A batch is bounded by payload size as well as by item count. ~4 chars/token
 * is the usual English rule of thumb, making this roughly 75k tokens — well
 * inside what the endpoint accepts even where that estimate is off by half, as
 * it is for code or CJK text. It is a guard against a 400 on a batch of long
 * chunks, not an exact accounting: a single input over the model's own
 * per-content token limit is still rejected upstream, and that error is
 * surfaced verbatim rather than being hidden by silent truncation.
 */
const MAX_BATCH_CHARS = 300_000;

const GOOGLE_EMBEDDING_NOTES =
  'Google text-embedding-004 (768 dims) via the Generative Language API. Document text IS sent to Google and billed to your account; it leaves this machine. The API key stays in the server environment and is never sent to the browser or placed in a URL.';

interface GoogleEmbeddingResponse {
  embeddings?: { values?: number[] }[];
}

/** Extracts the provider's own error text. The request payload is never included. */
async function errorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: unknown } };
    const message = body?.error?.message;
    if (typeof message === 'string' && message.trim().length > 0) return excerpt(message, 200);
  } catch {
    // Non-JSON error body (gateway HTML, empty 502). Fall through to the status.
  }
  return res.statusText || 'no error message returned';
}

export function describeGoogleEmbedding(env: ProviderEnv = EMPTY_ENV): ProviderDescriptor {
  const base = {
    id: GOOGLE_EMBEDDING_ID,
    label: 'Google text-embedding-004',
    kind: 'external' as const,
    isExternal: true,
    notes: GOOGLE_EMBEDDING_NOTES,
  };
  if (env.forceLocal) {
    return {
      ...base,
      available: false,
      unavailableReason:
        'Disabled: RAGLAB_FORCE_LOCAL is set, so this deployment refuses to send text to any external provider.',
    };
  }
  if (!hasKey(env, 'googleApiKey')) {
    return {
      ...base,
      available: false,
      unavailableReason: `Set ${envVarNameFor('googleApiKey')} in the server environment to enable this provider.`,
    };
  }
  return { ...base, available: true };
}

interface Pending {
  index: number;
  text: string;
}

/**
 * Splits the work into requests bounded by both input count and total
 * characters. A single input larger than the whole budget still gets its own
 * request — it is never dropped, merged or truncated here — so the loop always
 * makes progress and every input is sent exactly once.
 */
function planBatches(items: Pending[]): Pending[][] {
  const batches: Pending[][] = [];
  let current: Pending[] = [];
  let chars = 0;
  for (const item of items) {
    const full = current.length >= MAX_BATCH || chars + item.text.length > MAX_BATCH_CHARS;
    if (current.length > 0 && full) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += item.text.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export interface GoogleEmbeddingOptions {
  apiKey: string;
  /** Cancels in-flight requests; every batch in a call shares it. */
  signal?: AbortSignal;
}

export class GoogleEmbeddingProvider implements EmbeddingProvider {
  readonly descriptor: ProviderDescriptor;
  readonly dimensions = GOOGLE_EMBEDDING_DIMENSIONS;
  /** Native private field: invisible to JSON.stringify and structuredClone. */
  readonly #apiKey: string;
  readonly #signal?: AbortSignal;

  constructor(options: GoogleEmbeddingOptions) {
    const apiKey = options.apiKey?.trim() ?? '';
    if (apiKey.length === 0) {
      // Checked here as well as in the factory: a blank key would otherwise
      // become an opaque 403 on the first chunk of an indexing run.
      throw new Error(
        `Google embeddings need a non-empty ${envVarNameFor('googleApiKey')}. Set it in the server environment.`,
      );
    }
    this.#apiKey = apiKey;
    this.#signal = options.signal;
    this.descriptor = describeGoogleEmbedding({ googleApiKey: apiKey });
  }

  async embed(text: string): Promise<number[]> {
    const [vector] = await this.embedBatch([text]);
    return vector;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = new Array<number[]>(texts.length);

    // The API rejects empty content, so blanks are answered locally with a zero
    // vector instead of failing the whole batch. A zero vector scores 0 against
    // everything, which is the honest answer for text with no content.
    const sendable: Pending[] = [];
    texts.forEach((text, index) => {
      if (text.trim().length === 0) out[index] = new Array<number>(this.dimensions).fill(0);
      else sendable.push({ index, text });
    });

    for (const batch of planBatches(sendable)) {
      const vectors = await this.#request(batch.map((item) => item.text));
      batch.forEach((item, j) => {
        out[item.index] = vectors[j];
      });
    }
    return out;
  }

  async #request(inputs: string[]): Promise<number[][]> {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        // Header, never a query string: URLs end up in access logs and traces.
        'x-goog-api-key': this.#apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        requests: inputs.map((text) => ({ model: MODEL, content: { parts: [{ text }] } })),
      }),
      signal: this.#signal,
    });

    if (!res.ok) {
      throw new Error(`Google embeddings failed (HTTP ${res.status}): ${await errorMessage(res)}`);
    }

    const body = (await res.json()) as GoogleEmbeddingResponse;
    const embeddings = Array.isArray(body.embeddings) ? body.embeddings : [];
    if (embeddings.length !== inputs.length) {
      throw new Error(
        `Google returned ${embeddings.length} embeddings for ${inputs.length} inputs; the batch cannot be aligned.`,
      );
    }
    // batchEmbedContents answers strictly in request order — there is no index
    // field to verify against, so the length check above is the only guard.
    return embeddings.map((item, i) => {
      const values = item.values;
      if (!Array.isArray(values) || values.length === 0) {
        throw new Error(`Google returned no embedding for input ${i} of the batch.`);
      }
      // The declared width is what the engine reports and what the vector store
      // is sized for, so a different one is an error rather than something to
      // pass through and discover later as a dimension mismatch.
      if (values.length !== GOOGLE_EMBEDDING_DIMENSIONS) {
        throw new Error(
          `Google returned a ${values.length}-dimensional vector for input ${i}; this provider advertises ${GOOGLE_EMBEDDING_DIMENSIONS}.`,
        );
      }
      if (!values.every((v) => Number.isFinite(v))) {
        throw new Error(`Google returned a non-finite value in the vector for input ${i} of the batch.`);
      }
      return values;
    });
  }
}

export function createGoogleEmbeddingProvider(env: ProviderEnv = EMPTY_ENV): GoogleEmbeddingProvider {
  const descriptor = describeGoogleEmbedding(env);
  const apiKey = env.googleApiKey;
  if (!descriptor.available || !apiKey) {
    throw new Error(descriptor.unavailableReason ?? `${descriptor.label} is not configured.`);
  }
  return new GoogleEmbeddingProvider({ apiKey });
}
