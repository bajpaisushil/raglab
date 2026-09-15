import { ANTHROPIC_LLM_ID, OPENAI_LLM_ID, GOOGLE_LLM_ID, AUTO_LLM_ID } from '@/providers/llms';
import type { ProviderEnv, ProviderEnvKey } from '@/providers/env';

/**
 * Merging a caller-supplied API key into the server environment for the life of
 * one request.
 *
 * Two rules make this safe to expose on a public route:
 *
 * 1. `RAGLAB_FORCE_LOCAL` wins. `readServerEnv` already strips credentials when
 *    it is set, and a caller key must not reinstate them — a deployment that
 *    declares it will not call out cannot be argued into calling out.
 * 2. A key is bound to the provider it was sent for. Without this, a key typed
 *    into one field could be forwarded to a different vendor's endpoint.
 */

const ENV_KEY_FOR_PROVIDER: Record<string, ProviderEnvKey> = {
  [ANTHROPIC_LLM_ID]: 'anthropicApiKey',
  [OPENAI_LLM_ID]: 'openaiApiKey',
  [GOOGLE_LLM_ID]: 'googleApiKey',
};

export function applyCallerKey(env: ProviderEnv, providerId: string, apiKey?: string): ProviderEnv {
  const key = apiKey?.trim();
  if (!key || env.forceLocal) return env;

  // `auto` is resolved server-side and may land on any hosted vendor, so a key
  // sent with it cannot be attributed to one. Ignore it rather than guess.
  if (providerId === AUTO_LLM_ID) return env;

  const envKey = ENV_KEY_FOR_PROVIDER[providerId];
  if (!envKey) return env;

  return { ...env, [envKey]: key };
}
