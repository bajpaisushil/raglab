import type { EmbeddingProvider, ProviderDescriptor } from '@/core/types';
import { excerpt } from '@/core/util/text';
import { EMPTY_ENV, type ProviderEnv } from '@/providers/env';
import { DEMO_EMBEDDING_ID, DemoEmbeddingProvider, describeDemoEmbedding } from './demo';
import {
  LOCAL_EMBEDDING_ID,
  createLocalEmbeddingProvider,
  describeLocalEmbedding,
  localEmbeddingLoadState,
} from './local';
import { OPENAI_EMBEDDING_ID, createOpenAIEmbeddingProvider, describeOpenAIEmbedding } from './openai';
import { GOOGLE_EMBEDDING_ID, createGoogleEmbeddingProvider, describeGoogleEmbedding } from './google';

export { DEMO_EMBEDDING_ID } from './demo';
export { LOCAL_EMBEDDING_ID } from './local';
export { OPENAI_EMBEDDING_ID } from './openai';
export { GOOGLE_EMBEDDING_ID } from './google';
export { DemoEmbeddingProvider, demoEmbed } from './demo';
export { LocalEmbeddingProvider } from './local';
export { OpenAIEmbeddingProvider } from './openai';
export { GoogleEmbeddingProvider } from './google';

export const EMBEDDING_PROVIDER_IDS: readonly string[] = [
  DEMO_EMBEDDING_ID,
  LOCAL_EMBEDDING_ID,
  OPENAI_EMBEDDING_ID,
  GOOGLE_EMBEDDING_ID,
] as const;

/** Stateless and cheap, so one instance serves every caller. */
const demoProvider = new DemoEmbeddingProvider();

/**
 * Ordered cheapest-and-most-private first, which is also the order the UI
 * shows them in: the default should be the one that costs nothing and sends
 * nothing anywhere.
 */
export function listEmbeddingProviders(env: ProviderEnv = EMPTY_ENV): ProviderDescriptor[] {
  return [
    describeDemoEmbedding(),
    describeLocalEmbedding(),
    describeOpenAIEmbedding(env),
    describeGoogleEmbedding(env),
  ];
}

export function getEmbeddingProvider(id: string, env: ProviderEnv = EMPTY_ENV): EmbeddingProvider {
  switch (id) {
    case DEMO_EMBEDDING_ID:
      return demoProvider;

    case LOCAL_EMBEDDING_ID: {
      // Only refuse when the optional package is known to be absent. Before the
      // first probe resolves, availability is genuinely unknown, and the
      // provider itself raises the install instructions on first use.
      if (localEmbeddingLoadState() === 'missing') {
        const descriptor = describeLocalEmbedding();
        throw new Error(descriptor.unavailableReason ?? `${descriptor.label} is not available.`);
      }
      return createLocalEmbeddingProvider();
    }

    case OPENAI_EMBEDDING_ID:
      return createOpenAIEmbeddingProvider(env);

    case GOOGLE_EMBEDDING_ID:
      return createGoogleEmbeddingProvider(env);

    default:
      throw new Error(
        `Unknown embedding provider "${excerpt(id, 60)}". Available ids: ${EMBEDDING_PROVIDER_IDS.join(', ')}.`,
      );
  }
}
