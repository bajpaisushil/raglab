import type { GenerateInput, GenerateOutput, LLMProvider, ProviderDescriptor } from '@/core/types';
import { fetchWithRetry } from '@/providers/http-retry';
import { citationsFromAnswer, looksLikeAbstention } from '@/core/context';
import { redactSecretsInText } from '@/core/security/sanitize';
import { excerpt } from '@/core/util/text';
import { EMPTY_ENV, envVarNameFor, hasKey, type ProviderEnv } from '@/providers/env';

export const OPENAI_LLM_ID = 'openai-gpt-4o-mini';

const MODEL = 'gpt-4o-mini';
const ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_MAX_TOKENS = 1024;
/** An evaluation harness wants the least sampling noise the API will give it. */
const DEFAULT_TEMPERATURE = 0;

const OPENAI_LLM_NOTES =
  'OpenAI gpt-4o-mini via the Chat Completions API. The question AND every retrieved context block ARE transmitted to OpenAI and billed to your account. The API key stays in the server environment and is never sent to the browser.';

/**
 * The whole rendered prompt is sent as a single user message, system
 * instructions included inline, rather than split into a `system` role.
 * RAGLab promises that the prompt shown in the Context Inspector is
 * byte-for-byte what was transmitted; splitting it would make the displayed
 * string a reconstruction, and sending both would transmit the instructions
 * twice.
 */
const TRANSPORT_NOTE =
  'The rendered prompt was sent verbatim as one user message (system instructions inline), so the inspected prompt is exactly what OpenAI received.';

const NON_DETERMINISM_NOTE =
  'Not deterministic: even at temperature 0 the provider may return different text for identical input.';

/**
 * `GenerateOutput.abstained` is inferred from the answer text, not reported by
 * the model, so the flag says so wherever it is set.
 */
const ABSTENTION_NOTE =
  'Recorded as an abstention because the answer matches known refusal phrasings. That is a pattern match over the text, not a statement from the model: an unusual refusal reads as an answer, and an answer that merely notes a gap reads as a refusal.';

interface OpenAIChatResponse {
  choices?: {
    message?: { content?: unknown };
    finish_reason?: unknown;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/**
 * Extracts the provider's own error text.
 *
 * RAGLab never adds the prompt or the key to the message, but the upstream text
 * is written by someone else — an authentication failure can quote key material
 * back — so it is passed through `redactSecretsInText` before it can reach a
 * route handler and, from there, the browser.
 */
async function errorMessage(res: Response, apiKey: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: unknown } };
    const message = body?.error?.message;
    if (typeof message === 'string' && message.trim().length > 0) {
      return redactSecretsInText(excerpt(message, 200), apiKey);
    }
  } catch {
    // Non-JSON error body (gateway HTML, empty 502). Fall through to the status.
  }
  return res.statusText || 'no error message returned';
}

export function describeOpenAILLM(env: ProviderEnv = EMPTY_ENV): ProviderDescriptor {
  const base = {
    id: OPENAI_LLM_ID,
    label: 'OpenAI gpt-4o-mini',
    kind: 'external' as const,
    isExternal: true,
    notes: OPENAI_LLM_NOTES,
  };
  if (env.forceLocal) {
    return {
      ...base,
      available: false,
      unavailableReason: 'Disabled: RAGLAB_FORCE_LOCAL=1 keeps this deployment fully local.',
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

export interface OpenAILLMOptions {
  apiKey: string;
}

export class OpenAILLMProvider implements LLMProvider {
  readonly descriptor: ProviderDescriptor;
  /** Native private field: invisible to JSON.stringify and structuredClone. */
  readonly #apiKey: string;

  constructor(options: OpenAILLMOptions) {
    this.#apiKey = options.apiKey;
    this.descriptor = describeOpenAILLM({ openaiApiKey: options.apiKey });
  }

  async generate(input: GenerateInput): Promise<GenerateOutput> {
    // A vendor 503/429 means "busy, try again", not "this request is bad".
    // Retrying here turns a transient spike into a slower answer instead of
    // a dead run; a 4xx that means a bad key or model still fails at once.
    const res = await fetchWithRetry(
      (signal) =>
        fetch(ENDPOINT, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.#apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: MODEL,
            messages: [{ role: 'user', content: input.prompt }],
            max_tokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
            temperature: input.temperature ?? DEFAULT_TEMPERATURE,
          }),
          signal,
        }),
      { signal: input.signal },
    );

    if (!res.ok) {
      // Status plus the provider's own message only: never the prompt, never the key.
      throw new Error(`OpenAI chat completion failed (HTTP ${res.status}): ${await errorMessage(res, this.#apiKey)}`);
    }

    const body = (await res.json()) as OpenAIChatResponse;
    const choice = body.choices?.[0];
    const text = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
    const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined;

    if (text.length === 0) {
      throw new Error(`OpenAI returned no text (finish reason: ${finishReason ?? 'unknown'}).`);
    }

    const { citations, unknownLabels } = citationsFromAnswer(text, input.context);
    const abstained = looksLikeAbstention(text);

    const notes = [OPENAI_LLM_NOTES, TRANSPORT_NOTE, NON_DETERMINISM_NOTE];
    if (abstained) notes.push(ABSTENTION_NOTE);
    if (unknownLabels.length > 0) {
      notes.push(
        `The answer cited ${unknownLabels.join(', ')}, which was not among the supplied context labels; those citations were dropped.`,
      );
    }
    if (citations.length === 0 && !abstained) {
      notes.push('The answer carries no [S#] labels, so no claim in it can be traced back to a retrieved chunk.');
    }
    if (finishReason === 'length') notes.push('The answer was cut off by the max-token limit.');

    return {
      text,
      citations,
      usage: { inputTokens: body.usage?.prompt_tokens, outputTokens: body.usage?.completion_tokens },
      finishReason,
      providerId: OPENAI_LLM_ID,
      isDeterministic: false,
      notes,
      abstained,
    };
  }
}

export function createOpenAILLMProvider(env: ProviderEnv = EMPTY_ENV): OpenAILLMProvider {
  const descriptor = describeOpenAILLM(env);
  const apiKey = env.openaiApiKey;
  if (!descriptor.available || !apiKey) {
    throw new Error(descriptor.unavailableReason ?? `${descriptor.label} is not configured.`);
  }
  return new OpenAILLMProvider({ apiKey });
}
