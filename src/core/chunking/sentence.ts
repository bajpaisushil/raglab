import type { Diagnostic } from '@/core/types';
import { diagnostic } from '@/core/types';
import { splitSentences } from '@/core/util/text';
import type { ChunkPlan, ChunkPlanner } from './fixed';

/**
 * Sentence packing. A sentence is never split, so the size budget is a ceiling
 * that a single long sentence is allowed to blow through — that is the honest
 * trade-off of this strategy and the reason `chunk.exceeds_max_size` exists.
 */
export const planSentenceChunks: ChunkPlanner = (doc, config, budget) => {
  const diagnostics: Diagnostic[] = [];
  const plans: ChunkPlan[] = [];
  const sentences = splitSentences(doc.text);
  if (sentences.length === 0) return { plans, diagnostics };

  const lengths = sentences.map((s) => s.end - s.start);
  const totalChars = lengths.reduce((a, b) => a + b, 0);
  const avgSentenceChars = Math.max(1, totalChars / sentences.length);

  /**
   * The overlap budget is configured in characters/tokens but this strategy can
   * only overlap whole sentences, so it is converted through the mean sentence
   * length of *this* document. On a document of long sentences an overlap of 50
   * characters therefore rounds to zero sentences rather than half a sentence.
   */
  const overlapSentences = budget.overlapChars <= 0 ? 0 : Math.max(0, Math.round(budget.overlapChars / avgSentenceChars));

  if (config.sentencesPerChunk > 0) {
    const per = Math.floor(config.sentencesPerChunk);
    const back = Math.min(overlapSentences, per - 1);
    const step = Math.max(1, per - back);
    for (let i = 0; i < sentences.length; i += step) {
      const endIdx = Math.min(sentences.length, i + per);
      plans.push({ charStart: sentences[i].start, charEnd: sentences[endIdx - 1].end });
      if (endIdx >= sentences.length) break;
    }
  } else {
    let i = 0;
    let previousEnd = 0;
    while (i < sentences.length) {
      let j = i;
      let used = 0;
      while (j < sentences.length) {
        if (j > i && used + lengths[j] > budget.chunkChars) break;
        used += lengths[j];
        j += 1;
      }
      // When the overlap sentence is so long that no further sentence fits, the
      // chunk would repeat the previous one verbatim. Take one new sentence over
      // budget instead — a duplicate chunk is worse than an oversized one.
      if (j <= previousEnd) j = previousEnd + 1;
      plans.push({ charStart: sentences[i].start, charEnd: sentences[j - 1].end });
      previousEnd = j;
      if (j >= sentences.length) break;
      const back = Math.min(overlapSentences, j - i - 1);
      i = j - back;
    }
  }

  if (budget.overlapChars > 0 && overlapSentences === 0) {
    diagnostics.push(
      diagnostic(
        'chunk.sentence_overlap_rounded_out',
        'info',
        `An overlap of ${budget.overlapChars} characters is smaller than half this document's mean sentence (${Math.round(avgSentenceChars)} characters), so chunks carry no overlap.`,
        'chunk',
        {
          strategy: 'sentence',
          overlapChars: budget.overlapChars,
          configuredOverlap: config.chunkOverlap,
          unit: config.unit,
          avgSentenceChars: Math.round(avgSentenceChars),
        },
      ),
    );
  }

  // Folded rather than spread: `Math.max(...lengths)` overflows the argument
  // limit on a document with hundreds of thousands of sentences.
  const longest = lengths.reduce((a, b) => Math.max(a, b), 0);
  const oversizedSentences = lengths.filter((l) => l > budget.chunkChars).length;
  if (oversizedSentences > 0) {
    diagnostics.push(
      diagnostic(
        'chunk.sentence_exceeds_budget',
        'info',
        `${oversizedSentences} sentence(s) are longer than the target chunk size and were kept whole (longest: ${longest} characters).`,
        'chunk',
        { strategy: 'sentence', oversizedSentences, longestSentenceChars: longest, chunkChars: budget.chunkChars },
      ),
    );
  }

  return { plans, diagnostics };
};
