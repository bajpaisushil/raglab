import type { GenerateInput, GenerateOutput, LLMProvider, ProviderDescriptor } from '@/core/types';
import { ABSTENTION_PHRASE, citationsFromAnswer, looksLikeAbstention } from '@/core/context';
import { estimateTokens } from '@/core/util/tokens';
import { progressCallbackFor } from '@/providers/model-progress';

/**
 * On-device text generation via transformers.js.
 *
 * Unlike the demo answerer this is a real language model: it generates rather
 * than copies, so it can answer a question whose answer is implied across
 * several sentences instead of written in one. Unlike the hosted providers it
 * runs in this process, so no document text leaves the device.
 *
 * The trade-off is stated plainly in the descriptor rather than buried: a
 * 0.5B model is small enough to run in a browser tab and small enough to
 * ignore its instructions. Expect weaker grounding, occasional missing
 * citations and the odd claim the context does not support. That is the
 * honest position of a model this size, and for a lab whose purpose is
 * studying failure modes it is a useful specimen, not a flaw to hide.
 */

export const LOCAL_LLM_ID = 'local-qwen2.5-0.5b-instruct';

const PACKAGE_NAME = '@huggingface/transformers';
const MODEL_ID = 'onnx-community/Qwen2.5-0.5B-Instruct';
const INSTALL_HINT = `npm install ${PACKAGE_NAME}`;

const DEFAULT_MAX_NEW_TOKENS = 256;

const LOCAL_LLM_NOTES =
  'Qwen2.5-0.5B-Instruct generating on this device via transformers.js. A real language model, so it can synthesise across passages rather than only copy sentences — but at 0.5B parameters it follows instructions imperfectly: it may miss citations, or state something the context does not support. Treat it as a weak-model baseline, not a reference answer. The first run downloads roughly 483 MB of q4f16 weights from the Hugging Face CDN and caches them in the browser; expect a wait of minutes on a normal connection. After that no text leaves the device. Requires the optional @huggingface/transformers package.';

// ---------------------------------------------------------------------------
// Optional dependency loading
// ---------------------------------------------------------------------------

/**
 * Optional fields, because this shape comes from an untyped dynamic import:
 * the compiler cannot check it, so the code must.
 */
interface GeneratedChunk {
  generated_text?: unknown;
}

type TextGenerator = (
  messages: { role: string; content: string }[],
  options: Record<string, unknown>,
) => Promise<GeneratedChunk[] | GeneratedChunk>;

interface TransformersModule {
  pipeline: (
    task: 'text-generation',
    model: string,
    options?: Record<string, unknown>,
  ) => Promise<TextGenerator>;
}

export type LocalLLMLoadState = 'unknown' | 'ready' | 'missing';

let loadState: LocalLLMLoadState = 'unknown';
let weightsReady = false;
let modulePromise: Promise<TransformersModule | null> | null = null;
let generatorPromise: Promise<TextGenerator> | null = null;

function missingPackageError(): Error {
  return new Error(
    `The on-device model needs the optional package '${PACKAGE_NAME}', which is not installed. ` +
      `Run \`${INSTALL_HINT}\` and restart the server, or choose another answer model.`,
  );
}

/**
 * A literal specifier, and no bundler-ignore comments, on purpose.
 *
 * Both were right while this package was genuinely absent from `package.json`:
 * a literal would have failed to typecheck and the bundler would have tried to
 * include something that was not there. Now that it is a declared dependency
 * they are actively wrong — a variable specifier cannot be statically analysed,
 * and an ignored import leaves the bare name `@huggingface/transformers` in the
 * browser, which has no import map and cannot resolve it. The result was a
 * provider that reported itself available from Node and then failed in the tab.
 *
 * Resolved normally, the package's `exports` map hands Node the `.node` build
 * and the browser `dist/transformers.web.js`, and the dynamic import keeps it
 * in its own chunk so the weights-capable bundle only loads when used.
 */
async function loadTransformers(): Promise<TransformersModule | null> {
  if (!modulePromise) {
    modulePromise = (async () => {
      try {
        const mod = (await import('@huggingface/transformers')) as unknown as
          | Partial<TransformersModule>
          | undefined;
        if (!mod || typeof mod.pipeline !== 'function') {
          loadState = 'missing';
          return null;
        }
        loadState = 'ready';
        return { pipeline: mod.pipeline };
      } catch {
        // A missing optional dependency must never break provider listing or
        // the rest of the app; it only makes this one provider unavailable.
        loadState = 'missing';
        return null;
      }
    })();
  }
  return modulePromise;
}

/** Cached across calls — loading the weights is the expensive part, not generating. */
async function getGenerator(): Promise<TextGenerator> {
  const mod = await loadTransformers();
  if (!mod) throw missingPackageError();

  if (!generatorPromise) {
    generatorPromise = (async () => {
      try {
        // q4f16 is 483 MB against plain q4's 786 MB for the same weights —
        // a 38% smaller first download, which on a browser-side model is the
        // difference users actually feel. WebGPU is used when the browser
        // exposes it and ignored otherwise.
        const pipe = await mod.pipeline('text-generation', MODEL_ID, {
          dtype: 'q4f16',
          progress_callback: progressCallbackFor('On-device Qwen2.5-0.5B'),
        });
        weightsReady = true;
        return pipe;
      } catch (e) {
        // Reset so a transient download failure can be retried on the next call.
        generatorPromise = null;
        weightsReady = false;
        const reason = e instanceof Error ? e.message : 'unknown error';
        throw new Error(`Could not load the local ${MODEL_ID} model: ${reason}`);
      }
    })();
  }
  return generatorPromise;
}

export function localLLMLoadState(): LocalLLMLoadState {
  return loadState;
}

/** True once the on-device Qwen2.5-0.5B weights have been downloaded and initialized in this session. */
export function isLocalLLMReady(): boolean {
  return weightsReady;
}

/** Explicitly downloads and initializes the on-device Qwen2.5-0.5B weights. */
export async function installLocalLLM(): Promise<void> {
  await getGenerator();
}

/**
 * Availability can only be known asynchronously, but provider listing is
 * synchronous, so the first listing reports the last-known state and kicks off
 * a probe that makes every later listing accurate.
 */
export function describeLocalLLM(): ProviderDescriptor {

  const base = {
    id: LOCAL_LLM_ID,
    label: 'On-device Qwen2.5-0.5B',
    kind: 'local' as const,
    isExternal: false,
    notes: LOCAL_LLM_NOTES,
  };

  // Optimistic while untried. Probing eagerly would import a 3.5 MB chunk on
  // every page load purely to answer a boolean, for a provider most sessions
  // never select. A genuine load failure surfaces at call time with a
  // specific message, which is more useful than a greyed-out option anyway.
  if (loadState !== 'missing') return { ...base, available: true };

  const reason =
    loadState === 'missing'
      ? `Optional package '${PACKAGE_NAME}' is not installed. Run \`${INSTALL_HINT}\` and restart to enable on-device generation.`
      : `Optional package '${PACKAGE_NAME}' has not been detected yet. If it is not installed, run \`${INSTALL_HINT}\`; RAGLab re-checks on the next provider listing.`;
  return { ...base, available: false, unavailableReason: reason };
}

// ---------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------

/**
 * transformers.js returns the whole conversation, so the reply is the last
 * assistant turn. The shape varies between task and version, hence the
 * defensive walk rather than an index.
 */
function replyTextFrom(raw: GeneratedChunk[] | GeneratedChunk): string {
  const first = Array.isArray(raw) ? raw[0] : raw;
  const generated = first?.generated_text;
  if (typeof generated === 'string') return generated.trim();
  if (Array.isArray(generated)) {
    for (let i = generated.length - 1; i >= 0; i -= 1) {
      const turn = generated[i] as { role?: unknown; content?: unknown } | undefined;
      if (turn && turn.role === 'assistant' && typeof turn.content === 'string') return turn.content.trim();
    }
  }
  return '';
}

const BASE_NOTES = [
  'Generated on this device by a 0.5B-parameter model. No text was sent anywhere.',
  'Not deterministic in the way the demo answerer is: sampling is disabled, but a small model is still sensitive to trivial changes in the context.',
  'A model this size follows the grounding and citation rules imperfectly. Verify every citation against the context on the Retrieval page before trusting an answer.',
  "Token counts are RAGLab's character/word estimate, not the model's tokenizer: treat them as approximate.",
];

export class LocalLLMProvider implements LLMProvider {
  readonly descriptor: ProviderDescriptor = describeLocalLLM();

  async generate(input: GenerateInput): Promise<GenerateOutput> {
    if (input.signal?.aborted) throw new Error('Request cancelled.');
    const generate = await getGenerator();
    if (input.signal?.aborted) throw new Error('Request cancelled.');

    // `input.prompt` already carries the system prompt inline (matching the
    // Context Inspector), so passing it as a single user turn avoids sending
    // the instructions twice and cuts browser prefill latency in half.
    const raw = await generate([{ role: 'user', content: input.prompt }], {
      max_new_tokens: input.maxTokens ?? DEFAULT_MAX_NEW_TOKENS,
      // Greedy: a 0.5B model sampling at temperature invents more, and the
      // point of this provider is a grounded baseline rather than variety.
      do_sample: false,
      return_full_text: false,
    });

    const text = replyTextFrom(raw);
    if (text.length === 0) {
      const message = `${ABSTENTION_PHRASE} The on-device model returned an empty response.`;
      return {
        text: message,
        citations: [],
        usage: { inputTokens: estimateTokens(input.prompt), outputTokens: 0 },
        finishReason: 'empty',
        providerId: LOCAL_LLM_ID,
        isDeterministic: false,
        notes: [...BASE_NOTES, 'The model produced no text. This is a model failure, not an abstention on the evidence.'],
        abstained: true,
      };
    }

    const { citations, unknownLabels } = citationsFromAnswer(text, input.context);
    const abstained = looksLikeAbstention(text);

    const notes = [...BASE_NOTES];
    if (abstained) {
      notes.push('The model declined to answer from this context. An honest abstention is a usable evaluation signal.');
    }
    if (unknownLabels.length > 0) {
      notes.push(
        `The answer cited ${unknownLabels.join(', ')}, which was not among the supplied context labels; those citations were dropped. Small models invent labels — this is the most common way their grounding fails.`,
      );
    }
    if (citations.length === 0 && !abstained) {
      notes.push(
        'The answer cited nothing, so no sentence can be traced to a passage. Treat it as ungrounded until checked against the context.',
      );
    }

    return {
      text,
      citations,
      usage: { inputTokens: estimateTokens(input.prompt), outputTokens: estimateTokens(text) },
      finishReason: 'stop',
      providerId: LOCAL_LLM_ID,
      isDeterministic: false,
      notes,
      abstained,
    };
  }
}

/** Stateless apart from the cached pipeline, so one instance serves every caller. */
export const localLLMProvider = new LocalLLMProvider();
