import type { EmbeddingProvider, ProviderDescriptor } from '@/core/types';
import { excerpt } from '@/core/util/text';
import { EMPTY_ENV, envVarNameFor, hasKey, type ProviderEnv } from '@/providers/env';

export const OPENAI_EMBEDDING_ID = 'openai-text-embedding-3-small';
export const OPENAI_EMBEDDING_DIMENSIONS = 1536;

const MODEL = 'text-embedding-3-small';
const ENDPOINT = 'https://api.openai.com/v1/embeddings';
/** The API accepts up to 2048 inputs per request; 96 keeps latency bounded. */
const MAX_BATCH = 96;
/**
 * A request is also capped by total tokens, not just input count, so batches
 * are split on an approximate character budget as well. ~4 chars/token is the
 * usual English rule of thumb, which makes this ~150k tokens — comfortably
 * under the documented per-request ceiling even where that estimate is off by
 * half, as it is for code or CJK text. It is a guard against a 400, not an
 * exact accounting: an input that exceeds the model's own context window is
 * still rejected upstream, and that error is surfaced verbatim.
 */
const MAX_BATCH_CHARS = 600_000;

const OPENAI_EMBEDDING_NOTES =
  'OpenAI text-embedding-3-small (1536 dims) over HTTPS. Document text IS sent to OpenAI and billed to your account; it leaves this machine. The API key stays in the server environment and is never sent to the browser.';

interface OpenAIEmbeddingResponse {
  data?: { index?: number; embedding?: number[] }[];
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

export function describeOpenAIEmbedding(env: ProviderEnv = EMPTY_ENV): ProviderDescriptor {
  const base = {
    id: OPENAI_EMBEDDING_ID,
    label: 'OpenAI text-embedding-3-small',
    kind: 'external' as const,
    isExternal: true,
    notes: OPENAI_EMBEDDING_NOTES,
  };
  if (env.forceLocal) {
    return {
      ...base,
      available: false,
      unavailableReason:
        'Disabled: RAGLAB_FORCE_LOCAL is set, so this deployment refuses to send text to any external provider.',
    };
  }
  if (!hasKey(env, 'openaiApiKey')) {
    return {
      ...base,
      available: false,
      unavailableReason: `Set ${envVarNameFor('openaiApiKey')} in the server environment to enable this provider.`,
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

export interface OpenAIEmbeddingOptions {
  apiKey: string;
  /** Cancels in-flight requests; every batch in a call shares it. */
  signal?: AbortSignal;
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly descriptor: ProviderDescriptor;
  readonly dimensions = OPENAI_EMBEDDING_DIMENSIONS;
  /** Native private field: invisible to JSON.stringify and structuredClone. */
  readonly #apiKey: string;
  readonly #signal?: AbortSignal;

  constructor(options: OpenAIEmbeddingOptions) {
    const apiKey = options.apiKey?.trim() ?? '';
    if (apiKey.length === 0) {
      // Checked here as well as in the factory: a blank key would otherwise
      // become an opaque 401 on the first chunk of an indexing run.
      throw new Error(
        `OpenAI embeddings need a non-empty ${envVarNameFor('openaiApiKey')}. Set it in the server environment.`,
      );
    }
    this.#apiKey = apiKey;
    this.#signal = options.signal;
    this.descriptor = describeOpenAIEmbedding({ openaiApiKey: apiKey });
  }

  async embed(text: string): Promise<number[]> {
    const [vector] = await this.embedBatch([text]);
    return vector;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = new Array<number[]>(texts.length);

    // The API rejects empty strings, so blanks are answered locally with a zero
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
        authorization: `Bearer ${this.#apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: MODEL, input: inputs }),
      signal: this.#signal,
    });

    if (!res.ok) {
      throw new Error(`OpenAI embeddings failed (HTTP ${res.status}): ${await errorMessage(res)}`);
    }

    const body = (await res.json()) as OpenAIEmbeddingResponse;
    const data = Array.isArray(body.data) ? body.data : [];
    if (data.length !== inputs.length) {
      throw new Error(
        `OpenAI returned ${data.length} embeddings for ${inputs.length} inputs; the batch cannot be aligned.`,
      );
    }
    // Documented to come back in order, but `index` is authoritative — a silent
    // misalignment would attach every chunk to the wrong vector.
    const ordered = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return ordered.map((item, i) => {
      // Duplicated or missing indices would survive the sort and silently
      // shuffle the mapping, so the sorted run is required to be 0..n-1.
      if (item.index !== undefined && item.index !== i) {
        throw new Error(
          `OpenAI returned embedding indices that are not a 0..${inputs.length - 1} run; the batch cannot be aligned.`,
        );
      }
      const values = item.embedding;
      if (!Array.isArray(values) || values.length === 0) {
        throw new Error(`OpenAI returned no embedding for input ${i} of the batch.`);
      }
      // The declared width is what the engine reports and what the vector store
      // is sized for, so a different one is an error rather than something to
      // pass through and discover later as a dimension mismatch.
      if (values.length !== OPENAI_EMBEDDING_DIMENSIONS) {
        throw new Error(
          `OpenAI returned a ${values.length}-dimensional vector for input ${i}; this provider advertises ${OPENAI_EMBEDDING_DIMENSIONS}.`,
        );
      }
      if (!values.every((v) => Number.isFinite(v))) {
        throw new Error(`OpenAI returned a non-finite value in the vector for input ${i} of the batch.`);
      }
      return values;
    });
  }
}

export function createOpenAIEmbeddingProvider(env: ProviderEnv = EMPTY_ENV): OpenAIEmbeddingProvider {
  const descriptor = describeOpenAIEmbedding(env);
  const apiKey = env.openaiApiKey;
  if (!descriptor.available || !apiKey) {
    throw new Error(descriptor.unavailableReason ?? `${descriptor.label} is not configured.`);
  }
  return new OpenAIEmbeddingProvider({ apiKey });
}
