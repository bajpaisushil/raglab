import type { GenerateInput, GenerateOutput, LLMProvider, ProviderDescriptor } from '@/core/types';
import { fetchWithRetry } from '@/providers/http-retry';
import { citationsFromAnswer, looksLikeAbstention } from '@/core/context';
import { redactSecretsInText } from '@/core/security/sanitize';
import { excerpt } from '@/core/util/text';
import { EMPTY_ENV, envVarNameFor, hasKey, type ProviderEnv } from '@/providers/env';

export const GOOGLE_LLM_ID = 'google-gemini-3.6-flash';

const MODEL = 'gemini-3.6-flash';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_TEMPERATURE = 0;

const GOOGLE_LLM_NOTES =
  'Google gemini-3.6-flash via the Generative Language API. The question AND every retrieved context block ARE transmitted to Google and billed to your account. The API key stays in the server environment, is sent as a header rather than in the URL, and is never sent to the browser.';

/**
 * The whole rendered prompt is sent as a single user turn, system instructions
 * included inline, rather than as `systemInstruction`. RAGLab promises that
 * the prompt shown in the Context Inspector is byte-for-byte what was
 * transmitted; splitting it would make the displayed string a reconstruction,
 * and sending both would transmit the instructions twice.
 */
const TRANSPORT_NOTE =
  'The rendered prompt was sent verbatim as one user turn (system instructions inline), so the inspected prompt is exactly what Google received.';

const NON_DETERMINISM_NOTE =
  'Not deterministic: even at temperature 0 the provider may return different text for identical input.';

/**
 * `GenerateOutput.abstained` is inferred from the answer text, not reported by
 * the model, so the flag says so wherever it is set.
 */
const ABSTENTION_NOTE =
  'Recorded as an abstention because the answer matches known refusal phrasings. That is a pattern match over the text, not a statement from the model: an unusual refusal reads as an answer, and an answer that merely notes a gap reads as a refusal.';

interface GoogleGenerateResponse {
  candidates?: {
    content?: { parts?: { text?: unknown }[] };
    finishReason?: unknown;
  }[];
  promptFeedback?: { blockReason?: unknown };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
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

export function describeGoogleLLM(env: ProviderEnv = EMPTY_ENV): ProviderDescriptor {
  const base = {
    id: GOOGLE_LLM_ID,
    label: 'Google gemini-3.6-flash',
    kind: 'external' as const,
    isExternal: true,
    notes: GOOGLE_LLM_NOTES,
  };
  if (env.forceLocal) {
    return {
      ...base,
      available: false,
      unavailableReason: 'Disabled: RAGLAB_FORCE_LOCAL=1 keeps this deployment fully local.',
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

export interface GoogleLLMOptions {
  apiKey: string;
}

export class GoogleLLMProvider implements LLMProvider {
  readonly descriptor: ProviderDescriptor;
  /** Native private field: invisible to JSON.stringify and structuredClone. */
  readonly #apiKey: string;

  constructor(options: GoogleLLMOptions) {
    this.#apiKey = options.apiKey;
    this.descriptor = describeGoogleLLM({ googleApiKey: options.apiKey });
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
            // Header, never a query string: URLs end up in access logs and traces.
            'x-goog-api-key': this.#apiKey,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
            generationConfig: {
              temperature: input.temperature ?? DEFAULT_TEMPERATURE,
              maxOutputTokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
            },
          }),
          signal,
        }),
      { signal: input.signal },
    );

    if (!res.ok) {
      // Status plus the provider's own message only: never the prompt, never the key.
      throw new Error(`Google generateContent failed (HTTP ${res.status}): ${await errorMessage(res, this.#apiKey)}`);
    }

    const body = (await res.json()) as GoogleGenerateResponse;

    const blockReason = body.promptFeedback?.blockReason;
    if (typeof blockReason === 'string' && blockReason.length > 0) {
      throw new Error(`Google blocked the request before generating (reason: ${blockReason}).`);
    }

    const candidate = body.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    const text = parts
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('')
      .trim();
    const finishReason = typeof candidate?.finishReason === 'string' ? candidate.finishReason : undefined;

    if (text.length === 0) {
      throw new Error(`Google returned no text (finish reason: ${finishReason ?? 'unknown'}).`);
    }

    const { citations, unknownLabels } = citationsFromAnswer(text, input.context);
    const abstained = looksLikeAbstention(text);

    const notes = [GOOGLE_LLM_NOTES, TRANSPORT_NOTE, NON_DETERMINISM_NOTE];
    if (abstained) notes.push(ABSTENTION_NOTE);
    if (unknownLabels.length > 0) {
      notes.push(
        `The answer cited ${unknownLabels.join(', ')}, which was not among the supplied context labels; those citations were dropped.`,
      );
    }
    if (citations.length === 0 && !abstained) {
      notes.push('The answer carries no [S#] labels, so no claim in it can be traced back to a retrieved chunk.');
    }
    if (finishReason === 'MAX_TOKENS') notes.push('The answer was cut off by the max-token limit.');
    if (finishReason === 'SAFETY' || finishReason === 'RECITATION') {
      notes.push(`Generation stopped early (${finishReason}); the answer may be incomplete.`);
    }

    return {
      text,
      citations,
      usage: {
        inputTokens: body.usageMetadata?.promptTokenCount,
        outputTokens: body.usageMetadata?.candidatesTokenCount,
      },
      finishReason,
      providerId: GOOGLE_LLM_ID,
      isDeterministic: false,
      notes,
      abstained,
    };
  }
}

export function createGoogleLLMProvider(env: ProviderEnv = EMPTY_ENV): GoogleLLMProvider {
  const descriptor = describeGoogleLLM(env);
  const apiKey = env.googleApiKey;
  if (!descriptor.available || !apiKey) {
    throw new Error(descriptor.unavailableReason ?? `${descriptor.label} is not configured.`);
  }
  return new GoogleLLMProvider({ apiKey });
}
