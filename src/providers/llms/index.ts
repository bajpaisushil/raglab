import type { LLMProvider, ProviderDescriptor } from '@/core/types';
import { excerpt } from '@/core/util/text';
import { EMPTY_ENV, type ProviderEnv } from '@/providers/env';
import { DEMO_LLM_ID, demoLLMProvider, describeDemoLLM } from './demo';
import { OPENAI_LLM_ID, createOpenAILLMProvider, describeOpenAILLM } from './openai';
import { ANTHROPIC_LLM_ID, createAnthropicLLMProvider, describeAnthropicLLM } from './anthropic';
import { GOOGLE_LLM_ID, createGoogleLLMProvider, describeGoogleLLM } from './google';
import { LOCAL_LLM_ID, localLLMProvider, describeLocalLLM } from './local';
import { AUTO_LLM_ID, createAutoLLMProvider, describeAutoLLM } from './auto';

/**
 * LLM registry.
 *
 * The demo answerer is always present and always available: RAGLab must run
 * end to end with no credentials at all. External providers are listed whether
 * or not they are configured, with an honest `available` flag and a reason, so
 * the UI can show what exists without pretending it is usable — and so the
 * privacy consequence of picking one is visible before it is picked.
 */

export { DEMO_LLM_ID } from './demo';
export { OPENAI_LLM_ID } from './openai';
export { ANTHROPIC_LLM_ID } from './anthropic';
export { GOOGLE_LLM_ID } from './google';
export { LOCAL_LLM_ID, localLLMLoadState, isLocalLLMReady, installLocalLLM } from './local';
export {
  AUTO_LLM_ID,
  resolveAuto,
  chooseAuto,
  autoChain,
  autoTierNote,
  type AutoCandidates,
  type AutoChoice,
} from './auto';
export { DemoLLMProvider, demoLLMProvider } from './demo';
export { OpenAILLMProvider } from './openai';
export { AnthropicLLMProvider } from './anthropic';
export { GoogleLLMProvider } from './google';
export { LocalLLMProvider, localLLMProvider } from './local';
export { AutoLLMProvider } from './auto';

export const LLM_PROVIDER_IDS: readonly string[] = [
  AUTO_LLM_ID,
  DEMO_LLM_ID,
  LOCAL_LLM_ID,
  OPENAI_LLM_ID,
  ANTHROPIC_LLM_ID,
  GOOGLE_LLM_ID,
] as const;

/**
 * Ordered most-private first, which is also the order the UI shows them in.
 * `auto` leads because it is the zero-decision choice, and it describes its
 * own current resolution rather than hiding behind the label.
 */
export function listLLMProviders(env: ProviderEnv = EMPTY_ENV): ProviderDescriptor[] {
  return [
    describeAutoLLM(env),
    describeDemoLLM(),
    describeLocalLLM(),
    describeOpenAILLM(env),
    describeAnthropicLLM(env),
    describeGoogleLLM(env),
  ];
}

export function getLLMProvider(id: string, env: ProviderEnv = EMPTY_ENV): LLMProvider {
  switch (id) {
    case AUTO_LLM_ID:
      return createAutoLLMProvider(env);
    case DEMO_LLM_ID:
      return demoLLMProvider;
    case LOCAL_LLM_ID:
      return localLLMProvider;
    case OPENAI_LLM_ID:
      return createOpenAILLMProvider(env);
    case ANTHROPIC_LLM_ID:
      return createAnthropicLLMProvider(env);
    case GOOGLE_LLM_ID:
      return createGoogleLLMProvider(env);
    default:
      throw new Error(
        `Unknown LLM provider "${excerpt(id, 60)}". Available ids: ${LLM_PROVIDER_IDS.join(', ')}.`,
      );
  }
}
