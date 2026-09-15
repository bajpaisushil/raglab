import type { ContextBlock, GenerateInput, GenerateOutput, LLMProvider, ProviderDescriptor } from '@/core/types';
import { ABSTENTION_PHRASE, citationForBlock } from '@/core/context';
import { contentTerms, isStopword, jaccard, splitSentences, stem, tokenizeWords, trigrams } from '@/core/util/text';
import { estimateTokens } from '@/core/util/tokens';
import { clamp } from '@/core/util/stats';

/**
 * The zero-configuration answerer: a real extractive QA baseline.
 *
 * It does not generate text. It splits the context blocks into sentences,
 * scores each one against the question, and returns the best few verbatim with
 * their citation labels. That makes it useless for anything requiring
 * synthesis and genuinely useful as an evaluation baseline: every answer is by
 * construction grounded, deterministic and traceable to a chunk, so a poor
 * answer is always a retrieval or chunking failure rather than a model one.
 */

export const DEMO_LLM_ID = 'demo-extractive';

const DEMO_LLM_NOTES =
  'Extractive baseline: selects whole sentences from the retrieved context by lexical overlap with the question. No generation, no synthesis, no network access - nothing leaves this process.';

/** Composite score a sentence must reach to be quoted at all. Below it, the provider abstains. */
const SELECTION_FLOOR = 0.35;
/** Never more than three sentences: beyond that an extractive answer becomes a digest of the context. */
const MAX_SENTENCES = 3;
/**
 * A supporting sentence must score within 25% of the best one. Without this a
 * confident single-sentence answer gets padded with two loosely-related
 * sentences, which reads like an answer while diluting the citation list.
 */
const RELATIVE_FLOOR = 0.75;
/** Character-trigram overlap above which two sentences are treated as saying the same thing. */
const REDUNDANCY_LIMIT = 0.6;
/** Matches per 100 tokens at which term density is considered saturated. */
const DENSITY_SATURATION = 8;

/**
 * Stated weights, summing to 1. Coverage dominates: at sentence length almost
 * any match looks "dense", so density is only a tie-breaker between sentences
 * that cover the question equally well.
 */
const WEIGHTS = { coverage: 0.7, density: 0.12, questionType: 0.18 } as const;

export function describeDemoLLM(): ProviderDescriptor {
  return {
    id: DEMO_LLM_ID,
    label: 'Demo extractive answerer',
    kind: 'demo',
    isExternal: false,
    notes: DEMO_LLM_NOTES,
    available: true,
  };
}

/**
 * Interrogatives and quantifiers that survive `contentTerms` but never appear
 * in the sentence that answers them. Left in, they dilute coverage: "what is
 * the nightly accommodation cap" would be a four-term query of which one term
 * is unmatchable by construction.
 */
const QUESTION_WORDS = new Set(['who', 'what', 'which', 'whom', 'whose', 'whether', 'many', 'much']);

/**
 * A token plus, for hyphenated compounds, its parts. The shared tokenizer
 * keeps `carried-over` and `full-time` whole, so without this a question about
 * "carried-over leave" would not match a document that writes "carried over".
 */
function variantsOf(token: string): string[] {
  const variants = [stem(token)];
  if (token.includes('-')) {
    for (const part of token.split('-')) {
      if (part.length > 1 && !isStopword(part)) variants.push(stem(part));
    }
  }
  return variants;
}

function queryStemsFor(question: string): Set<string> {
  const out = new Set<string>();
  for (const term of contentTerms(question)) {
    if (QUESTION_WORDS.has(term)) continue;
    for (const variant of variantsOf(term)) {
      if (!QUESTION_WORDS.has(variant)) out.add(variant);
    }
  }
  return out;
}

type QuestionType = 'count' | 'date' | 'person' | 'location' | 'reason' | 'definition' | 'generic';

/**
 * Question-type detection from the interrogative. Crude, but it is what lets
 * "how many days" prefer the sentence containing a numeral over the sentence
 * that merely repeats the question's nouns.
 */
function classifyQuestion(question: string): QuestionType {
  const q = question.toLowerCase();
  if (/\bhow\s+(?:many|much|long|old|far|often)\b/.test(q)) return 'count';
  if (/\bwhat\s+(?:is|was|are)\s+the\s+(?:number|amount|total|cost|price|limit|rate|percentage|fee)\b/.test(q)) {
    return 'count';
  }
  if (/\b(?:when|what\s+date|what\s+year|how\s+soon|deadline|by\s+what\s+time)\b/.test(q)) return 'date';
  if (/\b(?:who|whom|whose)\b/.test(q)) return 'person';
  if (/\bwhere\b/.test(q)) return 'location';
  if (/\b(?:why|for\s+what\s+reason|what\s+causes?)\b/.test(q)) return 'reason';
  if (/\b(?:what\s+(?:is|are)\s+(?:an?|the)\b|define\b|what\s+does\b.*\bmean\b)/.test(q)) return 'definition';
  return 'generic';
}

// "may" is deliberately absent: as a modal verb it appears in almost every
// policy sentence, and treating it as a month made unrelated sentences look
// like dated ones. A real May date is caught by the adjacent day number.
const MONTHS =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|\bMay\s+\d|\d\s+May\b/i;

/** How well a sentence matches the *shape* of answer the question asks for, 0..1. */
function questionTypeScore(sentence: string, type: QuestionType): number {
  switch (type) {
    case 'count': {
      if (/\d/.test(sentence) || /[%$£€]/.test(sentence)) return 1;
      if (/\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|half)\b/i.test(sentence)) {
        return 0.7;
      }
      return 0;
    }
    case 'date': {
      if (/\b(?:19|20)\d{2}\b/.test(sentence) || MONTHS.test(sentence) || /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/.test(sentence)) {
        return 1;
      }
      // A duration is often the answer to "when" in a policy document, but it
      // is a weaker signal than an actual date.
      if (/\b\d+\s+(?:day|week|month|year|hour)s?\b/i.test(sentence)) return 0.6;
      if (/\b(?:before|after|within|during|until|annually|monthly|quarterly)\b/i.test(sentence)) return 0.3;
      return 0;
    }
    case 'person': {
      if (/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/.test(sentence)) return 1;
      if (/\b(?:manager|director|officer|supervisor|team|department|committee|administrator|staff|employee)s?\b/i.test(sentence)) {
        return 0.6;
      }
      return 0;
    }
    case 'location': {
      if (/\b(?:in|at|on)\s+[A-Z][a-z]+/.test(sentence)) return 0.8;
      if (/\b(?:office|building|site|floor|room|portal|intranet|address|location)s?\b/i.test(sentence)) return 0.6;
      return 0;
    }
    case 'reason': {
      if (/\b(?:because|since|therefore|thus|hence|so\s+that|in\s+order\s+to|due\s+to|as\s+a\s+result|the\s+reason)\b/i.test(sentence)) {
        return 1;
      }
      return 0;
    }
    case 'definition': {
      if (/\b(?:is|are)\s+(?:defined\s+as|a|an|the)\b|\bmeans\b|\brefers\s+to\b|\bconsists\s+of\b/i.test(sentence)) return 0.8;
      return 0;
    }
    default:
      return 0;
  }
}

interface Candidate {
  blockIndex: number;
  order: number;
  text: string;
  score: number;
  coverage: number;
}

function scoreSentence(sentence: string, queryStems: Set<string>, type: QuestionType): { score: number; coverage: number } {
  const tokens = tokenizeWords(sentence);
  if (tokens.length === 0 || queryStems.size === 0) return { score: 0, coverage: 0 };

  const present = new Set<string>();
  let matches = 0;
  for (const token of tokens) {
    const hit = variantsOf(token).filter((variant) => queryStems.has(variant));
    if (hit.length === 0) continue;
    matches += 1;
    hit.forEach((variant) => present.add(variant));
  }

  const coverage = present.size / queryStems.size;
  // A sentence sharing no content word with the question is never quoted, no
  // matter how well it fits the question's shape. Answering "how many days?"
  // with an unrelated sentence that happens to contain a number is worse than
  // abstaining.
  if (coverage === 0) return { score: 0, coverage: 0 };

  const density = clamp((matches / tokens.length) * 100 / DENSITY_SATURATION, 0, 1);
  let score =
    WEIGHTS.coverage * coverage + WEIGHTS.density * density + WEIGHTS.questionType * questionTypeScore(sentence, type);

  // Fragments and headings match well per-token but rarely state anything.
  if (tokens.length < 5) score *= 0.6;
  else if (tokens.length < 9 && !/[.!?]$/.test(sentence.trim())) score *= 0.75;

  return { score: clamp(score, 0, 1), coverage };
}

/**
 * Drops a heading line that the sentence splitter glued to the first sentence
 * of a chunk ("Annual Leave\nAll full-time employees are entitled to...").
 * The result is still a verbatim substring of the chunk, so the quote stays
 * honest, but it reads as a sentence instead of as a fragment of layout.
 */
function trimLeadingHeading(sentence: string): string {
  let text = sentence;
  for (let i = 0; i < 3; i += 1) {
    const newline = text.indexOf('\n');
    if (newline < 0) break;
    const head = text.slice(0, newline).trim();
    const rest = text.slice(newline + 1).trim();
    if (rest.length === 0 || head.length >= 60 || /[.!?;:]$/.test(head)) break;
    text = rest;
  }
  return text;
}

function collectCandidates(blocks: ContextBlock[], queryStems: Set<string>, type: QuestionType): Candidate[] {
  const candidates: Candidate[] = [];
  blocks.forEach((block, blockIndex) => {
    splitSentences(block.text).forEach((sentence, order) => {
      const text = trimLeadingHeading(sentence.text.trim());
      if (text.length === 0) return;
      const { score, coverage } = scoreSentence(text, queryStems, type);
      candidates.push({ blockIndex, order, text, score, coverage });
    });
  });
  return candidates;
}

export class DemoLLMProvider implements LLMProvider {
  readonly descriptor: ProviderDescriptor = describeDemoLLM();

  async generate(input: GenerateInput): Promise<GenerateOutput> {
    const blocks = input.context;
    const queryStems = queryStemsFor(input.question);
    const type = classifyQuestion(input.question);

    const candidates = collectCandidates(blocks, queryStems, type);
    const ranked = [...candidates].sort(
      // Ties are broken by position so the same input always yields the same
      // answer - the whole point of a deterministic baseline.
      (a, b) => b.score - a.score || a.blockIndex - b.blockIndex || a.order - b.order,
    );
    const best = ranked.length > 0 ? ranked[0].score : 0;

    const baseNotes = [
      'Extractive: every sentence below is copied verbatim from the retrieved context. Nothing is generated, paraphrased or summarised.',
      'Deterministic: the same question and the same context always produce the same answer. No sampling, no temperature.',
      'No reasoning: it cannot combine facts across sentences, do arithmetic, resolve a contradiction or answer anything the corpus does not state in a single sentence.',
      `Selection is lexical (stemmed overlap with the question, plus a "${type}" question-type cue), so a well-worded but irrelevant sentence can win and a correct paraphrase can be missed.`,
      'Runs entirely in this process. No text is sent anywhere.',
      'Token counts are RAGLab\'s character/word estimate, not a tokenizer\'s: treat them as approximate.',
    ];

    if (blocks.length === 0 || queryStems.size === 0 || best < SELECTION_FLOOR) {
      const reason =
        blocks.length === 0
          ? 'No passages were retrieved for this question.'
          : queryStems.size === 0
            ? 'The question contains no content words to match on.'
            : `No sentence in the ${blocks.length} retrieved passage${blocks.length === 1 ? '' : 's'} scored above the extraction floor (best ${best.toFixed(2)}, floor ${SELECTION_FLOOR.toFixed(2)}).`;
      const text = `${ABSTENTION_PHRASE} ${reason}`;
      return {
        text,
        citations: [],
        usage: { inputTokens: estimateTokens(input.prompt), outputTokens: estimateTokens(text) },
        finishReason: 'abstained',
        providerId: DEMO_LLM_ID,
        isDeterministic: true,
        notes: [
          ...baseNotes,
          'Abstained rather than quoting a sentence that does not address the question. In an evaluation harness an honest failure is more useful than a fabricated answer.',
        ],
        abstained: true,
      };
    }

    const cutoff = Math.max(SELECTION_FLOOR, best * RELATIVE_FLOOR);
    const selected: Candidate[] = [];
    const selectedTrigrams: Set<string>[] = [];

    for (const candidate of ranked) {
      if (selected.length >= MAX_SENTENCES || candidate.score < cutoff) break;
      const grams = trigrams(candidate.text);
      // Overlapping chunks routinely contain the same sentence twice; quoting
      // it twice would look like two independent sources.
      if (selectedTrigrams.some((other) => jaccard(grams, other) > REDUNDANCY_LIMIT)) continue;
      selected.push(candidate);
      selectedTrigrams.push(grams);
    }

    // Restore document order so the quoted sentences read in sequence.
    selected.sort((a, b) => a.blockIndex - b.blockIndex || a.order - b.order);

    const text = selected
      .map((candidate) => `"${candidate.text}" [${blocks[candidate.blockIndex].citationLabel}]`)
      .join(' ');

    const citedBlocks = [...new Set(selected.map((candidate) => candidate.blockIndex))];
    const citations = citedBlocks.map((index) =>
      // Verified without qualification: the sentence is the block's own text.
      citationForBlock(blocks[index], true),
    );

    return {
      text,
      citations,
      usage: { inputTokens: estimateTokens(input.prompt), outputTokens: estimateTokens(text) },
      finishReason: 'stop',
      providerId: DEMO_LLM_ID,
      isDeterministic: true,
      notes: [
        ...baseNotes,
        `Quoted ${selected.length} of ${candidates.length} candidate sentences. Best sentence scored ${best.toFixed(2)} (floor ${SELECTION_FLOOR.toFixed(2)}) and contained ${Math.round(ranked[0].coverage * 100)}% of the question's content words.`,
      ],
      abstained: false,
    };
  }
}

/** Stateless, so one instance serves every caller. */
export const demoLLMProvider = new DemoLLMProvider();
