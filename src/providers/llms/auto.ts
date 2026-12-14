import type { GenerateInput, GenerateOutput, LLMProvider, ProviderDescriptor, ProviderKind } from '@/core/types';
import { EMPTY_ENV, hasKey, type ProviderEnv } from '@/providers/env';
import { ANTHROPIC_LLM_ID, createAnthropicLLMProvider } from './anthropic';
import { OPENAI_LLM_ID, createOpenAILLMProvider } from './openai';
import { GOOGLE_LLM_ID, createGoogleLLMProvider } from './google';
import { LOCAL_LLM_ID, isLocalLLMReady, localLLMProvider } from './local';
import { DEMO_LLM_ID, demoLLMProvider } from './demo';

/**
 * Resolves to the best answerer this deployment can actually reach:
 * a hosted model whose key is configured, then the on-device model, then the
 * extractive baseline that always works.
 *
 * A key may come from the caller (bring-your-own) or from the server
 * environment. By the time a `ProviderEnv` reaches this module the two have
 * already been merged, so it never needs to know which.
 *
 * The reason this is a separate, explicitly selectable provider rather than a
 * fallback hidden inside every provider is a privacy one. RAGLab's picker
 * states whether each provider sends data out *before* it is chosen. A silent
 * fallback would make that label a guess. Choosing `auto` is choosing "use
 * whatever is available", and the answer reports which tier actually served it
 * so the choice stays inspectable afterwards.
 */

export const AUTO_LLM_ID = 'auto';

const AUTO_LLM_NOTES =
  'Resolves at call time to the best available answerer: a hosted model if its key is configured, otherwise the on-device model, otherwise the extractive baseline. Because a hosted model may serve the call, selecting this can send document text off the device — the answer states which tier actually ran.';

/** Hosted models in preference order, strongest first. */
const HOSTED = [
  { id: ANTHROPIC_LLM_ID, envKey: 'anthropicApiKey', label: 'Claude' },
  { id: OPENAI_LLM_ID, envKey: 'openaiApiKey', label: 'GPT' },
  { id: GOOGLE_LLM_ID, envKey: 'googleApiKey', label: 'Gemini' },
] as const;

/**
 * What the chain can reach. Expressed as plain booleans so the browser — which
 * never holds a `ProviderEnv` — can answer the same question from the provider
 * catalogue plus whatever keys the user typed.
 */
export interface AutoCandidates {
  anthropic: boolean;
  openai: boolean;
  google: boolean;
  onDevice: boolean;
}

export interface AutoChoice {
  /** The concrete provider id the chain selected. */
  id: string;
  tier: 'hosted' | 'on-device' | 'extractive';
  reason: string;
  sendsDataOut: boolean;
  /** The chosen provider's own kind, so `auto` never misreports what ran. */
  kind: ProviderKind;
}

/**
 * The full preference order, not just the winner.
 *
 * Configured is not the same as reachable: offline, or during a vendor outage,
 * a hosted tier can be selected and still fail. A chain that cannot degrade is
 * not a chain, so callers get every tier and fall through on failure.
 */
export function autoChain(candidates: AutoCandidates): AutoChoice[] {
  const chain: AutoChoice[] = [];
  const reachable: Record<string, boolean> = {
    [ANTHROPIC_LLM_ID]: candidates.anthropic,
    [OPENAI_LLM_ID]: candidates.openai,
    [GOOGLE_LLM_ID]: candidates.google,
  };
  for (const entry of HOSTED) {
    if (!reachable[entry.id]) continue;
    chain.push({
      id: entry.id,
      tier: 'hosted',
      reason: `${entry.label} — its API key is configured.`,
      sendsDataOut: true,
      kind: 'external',
    });
  }
  if (candidates.onDevice) {
    chain.push({
      id: LOCAL_LLM_ID,
      tier: 'on-device',
      reason: 'the on-device model ran. Nothing left this device.',
      sendsDataOut: false,
      kind: 'local',
    });
  }
  chain.push({
    id: DEMO_LLM_ID,
    tier: 'extractive',
    reason:
      'the extractive baseline ran. It copies sentences and cannot synthesise — a question whose answer is not written in one sentence will be declined.',
    sendsDataOut: false,
    kind: 'demo',
  });
  return chain;
}

/** Pure decision, shared by the server resolver, the browser resolver and the UI. */
export function chooseAuto(candidates: AutoCandidates): AutoChoice {
  const reachable: Record<string, boolean> = {
    [ANTHROPIC_LLM_ID]: candidates.anthropic,
    [OPENAI_LLM_ID]: candidates.openai,
    [GOOGLE_LLM_ID]: candidates.google,
  };

  for (const entry of HOSTED) {
    if (!reachable[entry.id]) continue;
    return {
      id: entry.id,
      tier: 'hosted',
      reason: `${entry.label} — its API key is configured.`,
      sendsDataOut: true,
      kind: 'external',
    };
  }

  if (candidates.onDevice) {
    return {
      id: LOCAL_LLM_ID,
      tier: 'on-device',
      reason: 'No hosted API key is configured, so the on-device model ran. Nothing left this device.',
      sendsDataOut: false,
      kind: 'local',
    };
  }

  return {
    id: DEMO_LLM_ID,
    tier: 'extractive',
    reason:
      'No hosted key and no on-device model, so the extractive baseline ran. It copies sentences and cannot synthesise — a question whose answer is not written in one sentence will be declined.',
    sendsDataOut: false,
    kind: 'demo',
  };
}

/** Server-side view of the chain, reading credentials from the environment. */
export function resolveAuto(env: ProviderEnv = EMPTY_ENV): AutoChoice {
  return chooseAuto(candidatesFor(env));
}

function providerFor(id: string, env: ProviderEnv): LLMProvider {
  switch (id) {
    case ANTHROPIC_LLM_ID:
      return createAnthropicLLMProvider(env);
    case OPENAI_LLM_ID:
      return createOpenAILLMProvider(env);
    case GOOGLE_LLM_ID:
      return createGoogleLLMProvider(env);
    case LOCAL_LLM_ID:
      return localLLMProvider;
    default:
      return demoLLMProvider;
  }
}

export function describeAutoLLM(env: ProviderEnv = EMPTY_ENV): ProviderDescriptor {
  const choice = resolveAuto(env);
  return {
    id: AUTO_LLM_ID,
    label: 'Auto (best available)',
    // The kind of whatever it currently resolves to, never a synthetic 'auto':
    // the picker's local/sends-data-out labelling reads this.
    kind: choice.kind,
    isExternal: choice.sendsDataOut,
    notes: `${AUTO_LLM_NOTES} Right now it resolves to: ${choice.reason}`,
    available: true,
  };
}

/** Prefixed onto the answer's notes so the served tier is never a guess. */
export function autoTierNote(choice: AutoChoice, skipped: string[] = []): string {
  const head = `Auto served this from the ${choice.tier} tier: ${choice.reason}`;
  // A silent downgrade would let a much weaker answer pass for the model the
  // user believes they selected.
  return skipped.length === 0 ? head : `${head} Fell back after ${skipped.join('; ')}.`;
}

/** Availability as `ProviderEnv` sees it, shared by resolve and describe. */
function candidatesFor(env: ProviderEnv): AutoCandidates {
  return {
    anthropic: hasKey(env, 'anthropicApiKey'),
    openai: hasKey(env, 'openaiApiKey'),
    google: hasKey(env, 'googleApiKey'),
    onDevice: isLocalLLMReady(),
  };
}

export class AutoLLMProvider implements LLMProvider {
  readonly descriptor: ProviderDescriptor;
  private readonly env: ProviderEnv;

  constructor(env: ProviderEnv = EMPTY_ENV) {
    this.env = env;
    this.descriptor = describeAutoLLM(env);
  }

  async generate(input: GenerateInput): Promise<GenerateOutput> {
    // Resolved per call, not per construction: a key can be added between two
    // questions, and the second one should use it.
    const chain = autoChain(candidatesFor(this.env));
    const hostedChain = chain.filter((c) => c.tier === 'hosted');
    const skipped: string[] = [];

    // When one or more hosted API keys are configured, only fall through across
    // other hosted keys — never silently swallow a quota/auth failure into a
    // 483 MB local download or an extractive baseline. The caller needs to see
    // the real API error and choose whether to install the local model.
    const activeChain = hostedChain.length > 0 ? hostedChain : chain;

    for (let i = 0; i < activeChain.length; i += 1) {
      const choice = activeChain[i];
      try {
        const out = await providerFor(choice.id, this.env).generate(input);
        const notes = [autoTierNote(choice, skipped), ...out.notes];
        return { ...out, notes };
      } catch (e) {
        if (i === activeChain.length - 1) throw e;
        skipped.push(`${choice.id} (${e instanceof Error ? e.message : 'failed'})`);
      }
    }
    throw new Error('No answer provider could be reached.');
  }
}

export function createAutoLLMProvider(env: ProviderEnv = EMPTY_ENV): LLMProvider {
  return new AutoLLMProvider(env);
}
