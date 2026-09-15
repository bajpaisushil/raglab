import type { GenerateInput, GenerateOutput, LLMProvider, ProviderDescriptor } from '@/core/types';
import { fetchWithRetry } from '@/providers/http-retry';
import { citationsFromAnswer, looksLikeAbstention } from '@/core/context';
import { redactSecretsInText } from '@/core/security/sanitize';
import { excerpt } from '@/core/util/text';
import { EMPTY_ENV, envVarNameFor, hasKey, type ProviderEnv } from '@/providers/env';

export const ANTHROPIC_LLM_ID = 'anthropic-claude-sonnet-5';

const MODEL = 'claude-sonnet-5';
const ENDPOINT = 'https://api.anthropic.com/v1/messages';
/** Required header; the Messages API rejects a request without a version. */
const API_VERSION = '2023-06-01';
/**
 * `max_tokens` is mandatory on the Messages API, so there is always a default.
 * It is generous because this model reasons before answering by default and
 * those tokens come out of the same budget: a tight ceiling can be spent
 * entirely on reasoning, leaving an empty response.
 */
const DEFAULT_MAX_TOKENS = 4096;

const ANTHROPIC_LLM_NOTES =
  'Anthropic claude-sonnet-5 via the Messages API. The question AND every retrieved context block ARE transmitted to Anthropic and billed to your account. The API key stays in the server environment and is never sent to the browser. This model exposes no temperature control, so identical runs can differ.';

/**
 * This model does not take sampling parameters — `temperature`, `top_p` and
 * `top_k` are rejected outright — so `GenerateInput.temperature` cannot be
 * honoured here. It is dropped from the request rather than passed through,
 * and a caller that set one is told so in the notes instead of getting a 400.
 */
const TEMPERATURE_NOTE =
  'This model does not accept a temperature parameter, so the temperature requested for this run was not applied. Output variation cannot be reduced from RAGLab for this provider.';

/**
 * The whole rendered prompt is sent as a single user message, system
 * instructions included inline, rather than in the API's `system` parameter.
 * RAGLab promises that the prompt shown in the Context Inspector is
 * byte-for-byte what was transmitted; splitting it would make the displayed
 * string a reconstruction, and sending both would transmit the instructions
 * twice.
 */
const TRANSPORT_NOTE =
  'The rendered prompt was sent verbatim as one user message (system instructions inline), so the inspected prompt is exactly what Anthropic received.';

const NON_DETERMINISM_NOTE =
  'Not deterministic: the provider may return different text for identical input, and this model exposes no sampling controls to reduce that.';

/**
 * `GenerateOutput.abstained` is inferred from the answer text, not reported by
 * the model, so the flag says so wherever it is set.
 */
const ABSTENTION_NOTE =
  'Recorded as an abstention because the answer matches known refusal phrasings. That is a pattern match over the text, not a statement from the model: an unusual refusal reads as an answer, and an answer that merely notes a gap reads as a refusal.';

interface AnthropicMessageResponse {
  content?: { type?: unknown; text?: unknown }[];
  stop_reason?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number };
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

export function describeAnthropicLLM(env: ProviderEnv = EMPTY_ENV): ProviderDescriptor {
  const base = {
    id: ANTHROPIC_LLM_ID,
    label: 'Anthropic claude-sonnet-5',
    kind: 'external' as const,
    isExternal: true,
    notes: ANTHROPIC_LLM_NOTES,
  };
  if (env.forceLocal) {
    return {
      ...base,
      available: false,
      unavailableReason: 'Disabled: RAGLAB_FORCE_LOCAL=1 keeps this deployment fully local.',
    };
  }
  if (!hasKey(env, 'anthropicApiKey')) {
    return {
      ...base,
      available: false,
      unavailableReason: `Set ${envVarNameFor('anthropicApiKey')} in the server environment to enable this provider.`,
    };
  }
  return { ...base, available: true };
}

export interface AnthropicLLMOptions {
  apiKey: string;
}

export class AnthropicLLMProvider implements LLMProvider {
  readonly descriptor: ProviderDescriptor;
  /** Native private field: invisible to JSON.stringify and structuredClone. */
  readonly #apiKey: string;

  constructor(options: AnthropicLLMOptions) {
    this.#apiKey = options.apiKey;
    this.descriptor = describeAnthropicLLM({ anthropicApiKey: options.apiKey });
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
            'x-api-key': this.#apiKey,
            'anthropic-version': API_VERSION,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: MODEL,
            max_tokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
            // No `temperature`/`top_p`/`top_k`: this model rejects them.
            messages: [{ role: 'user', content: input.prompt }],
          }),
          signal,
        }),
      { signal: input.signal },
    );

    if (!res.ok) {
      // Status plus the provider's own message only: never the prompt, never the key.
      throw new Error(`Anthropic message request failed (HTTP ${res.status}): ${await errorMessage(res, this.#apiKey)}`);
    }

    const body = (await res.json()) as AnthropicMessageResponse;
    const parts = Array.isArray(body.content) ? body.content : [];
    const text = parts
      .filter((part) => part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text as string)
      .join('')
      .trim();
    const finishReason = typeof body.stop_reason === 'string' ? body.stop_reason : undefined;

    if (text.length === 0) {
      throw new Error(
        finishReason === 'max_tokens'
          ? `Anthropic returned no text: the whole ${input.maxTokens ?? DEFAULT_MAX_TOKENS}-token output budget was consumed before an answer was written. Raise the answer token limit and retry.`
          : `Anthropic returned no text (stop reason: ${finishReason ?? 'unknown'}).`,
      );
    }

    const { citations, unknownLabels } = citationsFromAnswer(text, input.context);
    const abstained = looksLikeAbstention(text);

    const notes = [ANTHROPIC_LLM_NOTES, TRANSPORT_NOTE, NON_DETERMINISM_NOTE];
    if (input.temperature !== undefined) notes.push(TEMPERATURE_NOTE);
    if (abstained) notes.push(ABSTENTION_NOTE);
    if (unknownLabels.length > 0) {
      notes.push(
        `The answer cited ${unknownLabels.join(', ')}, which was not among the supplied context labels; those citations were dropped.`,
      );
    }
    if (citations.length === 0 && !abstained) {
      notes.push('The answer carries no [S#] labels, so no claim in it can be traced back to a retrieved chunk.');
    }
    if (finishReason === 'max_tokens') notes.push('The answer was cut off by the max-token limit.');

    return {
      text,
      citations,
      usage: { inputTokens: body.usage?.input_tokens, outputTokens: body.usage?.output_tokens },
      finishReason,
      providerId: ANTHROPIC_LLM_ID,
      isDeterministic: false,
      notes,
      abstained,
    };
  }
}

export function createAnthropicLLMProvider(env: ProviderEnv = EMPTY_ENV): AnthropicLLMProvider {
  const descriptor = describeAnthropicLLM(env);
  const apiKey = env.anthropicApiKey;
  if (!descriptor.available || !apiKey) {
    throw new Error(descriptor.unavailableReason ?? `${descriptor.label} is not configured.`);
  }
  return new AnthropicLLMProvider({ apiKey });
}
