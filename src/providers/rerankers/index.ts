import type { ProviderDescriptor, Reranker } from '@/core/types';
import { excerpt } from '@/core/util/text';
import { EMPTY_ENV, type ProviderEnv } from '@/providers/env';
import { DEMO_RERANKER_ID, demoReranker, describeDemoReranker } from './demo';

/**
 * Reranker registry.
 *
 * Only the local lexical reranker exists. No hosted reranking API is wired up,
 * and listing one as "unavailable" would advertise a capability a key could
 * never unlock — so the list stays honest at one entry. Adding a vendor means
 * adding one adapter here and one file beside this one.
 */

export { DEMO_RERANKER_ID } from './demo';
export { DemoReranker, demoReranker, describeDemoReranker } from './demo';

export const RERANKER_IDS: readonly string[] = [DEMO_RERANKER_ID] as const;

/** `env` is accepted for symmetry with the other registries; no reranker needs a credential. */
export function listRerankers(_env: ProviderEnv = EMPTY_ENV): ProviderDescriptor[] {
  return [describeDemoReranker()];
}

export function getReranker(id: string, _env: ProviderEnv = EMPTY_ENV): Reranker {
  if (id === DEMO_RERANKER_ID) return demoReranker;
  throw new Error(`Unknown reranker "${excerpt(id, 60)}". Available ids: ${RERANKER_IDS.join(', ')}.`);
}
