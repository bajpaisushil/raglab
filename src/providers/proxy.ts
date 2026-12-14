import type {
  EmbeddingProvider,
  GenerateInput,
  GenerateOutput,
  LLMProvider,
  ProviderDescriptor,
  RerankInput,
  RerankResult,
  Reranker,
  SearchQuery,
  SearchResult,
  VectorRecord,
  VectorStore,
} from '@/core/types';

/**
 * Browser-side stand-ins for providers whose credentials live on the server.
 *
 * RAGLab's default execution mode keeps the entire pipeline in the browser, so
 * that with the local providers no document text ever leaves the device. When a
 * user deliberately selects an external provider, only the calls that genuinely
 * need the API key are proxied through RAGLab's own API route — the key stays
 * server-side and is never sent to the browser, and the rest of the pipeline
 * still runs locally.
 *
 * This is also the seam where a dedicated backend or worker would be attached
 * later: the domain layer only ever sees the provider interfaces.
 */

const PROXY_TIMEOUT_MS = 45_000;

async function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, PROXY_TIMEOUT_MS);

  const onCallerAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new Error('Request cancelled.');
    }
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    if (signal?.aborted) throw new Error('Request cancelled.');
    if (timedOut) {
      throw new Error(`Request timed out after ${Math.round(PROXY_TIMEOUT_MS / 1000)}s while waiting for the provider.`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }

  if (!res.ok) {
    const detail = await res.json().catch(() => ({}) as Record<string, unknown>);
    const message = typeof detail.error === 'string' ? detail.error : `Request failed (HTTP ${res.status})`;
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export class ProxyEmbeddingProvider implements EmbeddingProvider {
  constructor(
    readonly descriptor: ProviderDescriptor,
    readonly dimensions: number,
  ) {}

  async embed(text: string): Promise<number[]> {
    const [vector] = await this.embedBatch([text]);
    return vector;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    const { vectors } = await postJson<{ vectors: number[][] }>('/api/providers/embed', {
      providerId: this.descriptor.id,
      texts,
    });
    return vectors;
  }
}

export class ProxyLLMProvider implements LLMProvider {
  /**
   * `apiKey` is the caller's own credential, held in memory by the UI and sent
   * with each request. Omitted, the server falls back to its own environment.
   */
  constructor(
    readonly descriptor: ProviderDescriptor,
    private readonly apiKey?: string,
  ) {}

  async generate(input: GenerateInput): Promise<GenerateOutput> {
    // The AbortSignal is intentionally not forwarded as part of the payload —
    // it is a client-side concern handed to fetch directly.
    const { system, prompt, context, question, maxTokens, temperature } = input;
    return postJson<GenerateOutput>(
      '/api/providers/generate',
      {
        providerId: this.descriptor.id,
        system,
        prompt,
        context,
        question,
        maxTokens,
        temperature,
        ...(this.apiKey ? { apiKey: this.apiKey } : {}),
      },
      input.signal,
    );
  }
}

export class ProxyReranker implements Reranker {
  constructor(readonly descriptor: ProviderDescriptor) {}

  async rerank(input: RerankInput): Promise<RerankResult[]> {
    const { results } = await postJson<{ results: RerankResult[] }>('/api/providers/rerank', {
      providerId: this.descriptor.id,
      ...input,
    });
    return results;
  }
}

export class ProxyVectorStore implements VectorStore {
  constructor(readonly descriptor: ProviderDescriptor) {}

  async upsert(namespace: string, vectors: VectorRecord[]): Promise<void> {
    // Batched so a large index does not exceed the request body limit.
    const BATCH = 100;
    for (let i = 0; i < vectors.length; i += BATCH) {
      await postJson('/api/providers/vectorstore', {
        providerId: this.descriptor.id,
        op: 'upsert',
        namespace,
        vectors: vectors.slice(i, i + BATCH),
      });
    }
  }

  async search(namespace: string, query: SearchQuery): Promise<SearchResult[]> {
    const { results } = await postJson<{ results: SearchResult[] }>('/api/providers/vectorstore', {
      providerId: this.descriptor.id,
      op: 'search',
      namespace,
      query,
    });
    return results;
  }

  async deleteNamespace(namespace: string): Promise<void> {
    await postJson('/api/providers/vectorstore', {
      providerId: this.descriptor.id,
      op: 'deleteNamespace',
      namespace,
    });
  }

  async stats(namespace: string): Promise<{ count: number; dimensions: number | null }> {
    return postJson<{ count: number; dimensions: number | null }>('/api/providers/vectorstore', {
      providerId: this.descriptor.id,
      op: 'stats',
      namespace,
    });
  }
}
