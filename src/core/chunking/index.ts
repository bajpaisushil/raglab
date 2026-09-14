import type {
  Chunk,
  ChunkSet,
  ChunkingConfig,
  ChunkingStrategy,
  Diagnostic,
  DocumentBlock,
  DocumentSection,
  ParsedDocument,
} from '@/core/types';
import { DEFAULT_CHUNKING, diagnostic } from '@/core/types';
import { buildChunkMetadata } from '@/core/metadata';
import { derivedId } from '@/core/util/ids';
import { collapseWhitespace, excerpt } from '@/core/util/text';
import { estimateTokens } from '@/core/util/tokens';
import type { ChunkPlan, ChunkPlanner, SizeBudget } from './fixed';
import { planFixedChunks, resolveSizeBudget } from './fixed';
import { planRecursiveChunks } from './recursive';
import { planSentenceChunks } from './sentence';
import { flattenSections, planStructureChunks, sectionForSpan } from './structure';
import { computeChunkStats } from './stats';

export { computeChunkStats };
export type { ChunkPlan, ChunkPlanResult, SizeBudget } from './fixed';

const PLANNERS: Record<ChunkingStrategy, ChunkPlanner> = {
  fixed: planFixedChunks,
  recursive: planRecursiveChunks,
  sentence: planSentenceChunks,
  structure: planStructureChunks,
};

export const STRATEGY_INFO: Record<
  ChunkingStrategy,
  { label: string; description: string; bestFor: string; tradeoff: string }
> = {
  fixed: {
    label: 'Fixed size',
    description:
      'Slides a hard character (or approximate token) window across the document and cuts wherever the window ends, regardless of what is there. Consecutive windows share the configured overlap.',
    bestFor:
      'Predictable chunk counts and costs, uniform embeddings, and documents with no usable structure at all — OCR dumps, transcripts, log exports.',
    tradeoff:
      'Cuts land mid-sentence and often mid-word, so a chunk can begin with half a clause and lose the subject of the sentence it continues. Retrieval quality is the price of predictability.',
  },
  recursive: {
    label: 'Recursive character',
    description:
      'Tries each separator in priority order — paragraph, line, sentence, word — and only falls back to a harder cut when the gentler boundary leaves a piece over budget. Adjacent pieces are then packed up to the target size.',
    bestFor:
      'A sensible default for most prose. Keeps paragraphs intact when they fit and degrades gracefully when they do not.',
    tradeoff:
      'Boundaries depend on the separator list, so chunk sizes vary and a document with unusual punctuation can fall through to the hard cut without warning. It also knows nothing about headings, so a chunk can straddle two topics.',
  },
  sentence: {
    label: 'Sentence',
    description:
      'Segments the document into sentences and packs whole sentences together, either a fixed number per chunk or as many as fit the size budget. A sentence is never split.',
    bestFor:
      'Q&A over policy, legal and reference text where a truncated sentence changes the meaning, and for citation-grade retrieval where a quote must stand on its own.',
    tradeoff:
      'Chunk sizes are uneven and a single long sentence can exceed the maximum. Sentence detection is heuristic: abbreviations, decimals and list markers are handled, but unusual formatting will still be mis-segmented.',
  },
  structure: {
    label: 'Document structure',
    description:
      'Follows the inferred section tree: each chunk stays inside one section, long sections are split recursively, short sibling sections may be combined, and the heading breadcrumb can be carried into the chunk body.',
    bestFor:
      'Documents with real headings — policies, handbooks, manuals, specs — where the heading is what makes a passage interpretable and answerable.',
    tradeoff:
      'Entirely dependent on inferred structure, which is a heuristic: if headings were missed, this degrades towards recursive splitting. Section-bounded chunks also vary wildly in size, from a one-line clause to a long chapter.',
  },
};

const nowMs = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

const unitLabel = (config: ChunkingConfig): string => (config.unit === 'tokens' ? 'approx. tokens' : 'characters');

// ---------------------------------------------------------------------------
// Config normalization
// ---------------------------------------------------------------------------

const asNumber = (value: number, fallback: number): number =>
  Number.isFinite(value) ? Math.round(value) : fallback;

/**
 * Clamp configurations that cannot produce sane output. Every clamp is reported
 * so the UI can show what RAGLab changed rather than silently disagreeing with
 * the panel the user is looking at.
 */
export function normalizeChunkingConfig(config: ChunkingConfig): { config: ChunkingConfig; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const rawSeparators = Array.isArray(config.separators) ? config.separators : [];
  const next: ChunkingConfig = { ...config, separators: [...rawSeparators] };

  const clampNote = (field: string, from: number | string, to: number | string, why: string): void => {
    diagnostics.push(
      diagnostic('chunk.config_clamped', 'warn', `${field}: ${String(from)} -> ${String(to)}. ${why}`, 'chunk', {
        field,
        from,
        to,
      }),
    );
  };

  if (!Object.prototype.hasOwnProperty.call(PLANNERS, next.strategy)) {
    clampNote('strategy', String(next.strategy), DEFAULT_CHUNKING.strategy, 'Unknown strategy; used the default.');
    next.strategy = DEFAULT_CHUNKING.strategy;
  }

  // An unrecognized unit would otherwise be treated as characters everywhere
  // while the UI still showed the user's value, so it is corrected out loud.
  if (next.unit !== 'characters' && next.unit !== 'tokens') {
    clampNote('unit', String(next.unit), DEFAULT_CHUNKING.unit, 'Unknown size unit; used the default.');
    next.unit = DEFAULT_CHUNKING.unit;
  }

  next.chunkSize = asNumber(next.chunkSize, DEFAULT_CHUNKING.chunkSize);
  if (next.chunkSize <= 0) {
    clampNote('chunkSize', config.chunkSize, DEFAULT_CHUNKING.chunkSize, 'Chunk size must be positive.');
    next.chunkSize = DEFAULT_CHUNKING.chunkSize;
  }

  next.chunkOverlap = asNumber(next.chunkOverlap, 0);
  if (next.chunkOverlap < 0) {
    clampNote('chunkOverlap', config.chunkOverlap, 0, 'Overlap cannot be negative.');
    next.chunkOverlap = 0;
  }
  if (next.chunkOverlap >= next.chunkSize) {
    // With overlap >= size the window can never advance past its own tail, so
    // chunking would either loop forever or emit one chunk per character.
    const clamped = Math.floor(next.chunkSize / 2);
    clampNote(
      'chunkOverlap',
      config.chunkOverlap,
      clamped,
      'Overlap must be smaller than the chunk size or the window cannot advance; clamped to half the chunk size.',
    );
    next.chunkOverlap = clamped;
  }

  next.maxChunkSize = asNumber(next.maxChunkSize, DEFAULT_CHUNKING.maxChunkSize);
  if (next.maxChunkSize <= 0) {
    const clamped = Math.max(next.chunkSize * 2, DEFAULT_CHUNKING.maxChunkSize);
    clampNote('maxChunkSize', config.maxChunkSize, clamped, 'Maximum chunk size must be positive.');
    next.maxChunkSize = clamped;
  }
  if (next.maxChunkSize < next.chunkSize) {
    clampNote(
      'maxChunkSize',
      config.maxChunkSize,
      next.chunkSize,
      'Maximum was below the target size, which would flag every ordinary chunk; raised to the target.',
    );
    next.maxChunkSize = next.chunkSize;
  }

  next.minChunkSize = asNumber(next.minChunkSize, DEFAULT_CHUNKING.minChunkSize);
  if (next.minChunkSize < 0) {
    clampNote('minChunkSize', config.minChunkSize, 0, 'Minimum chunk size cannot be negative.');
    next.minChunkSize = 0;
  }
  if (next.minChunkSize > next.maxChunkSize) {
    clampNote(
      'minChunkSize',
      config.minChunkSize,
      next.maxChunkSize,
      'Minimum was above the maximum, so no chunk size would be acceptable; clamped to the maximum.',
    );
    next.minChunkSize = next.maxChunkSize;
  }
  if (next.minChunkSize > next.chunkSize) {
    clampNote(
      'minChunkSize',
      config.minChunkSize,
      next.chunkSize,
      'Minimum above the target size would mark every chunk as undersized; clamped to the target.',
    );
    next.minChunkSize = next.chunkSize;
  }

  next.sentencesPerChunk = asNumber(next.sentencesPerChunk, 0);
  if (next.sentencesPerChunk < 0) {
    clampNote('sentencesPerChunk', config.sentencesPerChunk, 0, 'Negative sentence counts are size-driven (0).');
    next.sentencesPerChunk = 0;
  }

  // A non-string separator would be coerced by `String.indexOf` and silently
  // split the document on the text "null" or "5", so those entries are dropped.
  const usableSeparators = next.separators.filter((sep) => typeof sep === 'string');
  if (usableSeparators.length !== next.separators.length) {
    clampNote(
      'separators',
      `${next.separators.length} entries`,
      `${usableSeparators.length} entries`,
      'Separators must be strings; dropped the entries that were not.',
    );
    next.separators = usableSeparators;
  }
  if (next.separators.length === 0) {
    clampNote(
      'separators',
      '[]',
      JSON.stringify(DEFAULT_CHUNKING.separators),
      'An empty separator list leaves the recursive splitter nothing to split on; restored the defaults.',
    );
    next.separators = [...DEFAULT_CHUNKING.separators];
  }
  const emptySeparator = next.separators.indexOf('');
  if (emptySeparator !== -1 && emptySeparator !== next.separators.length - 1) {
    diagnostics.push(
      diagnostic(
        'chunk.separator_unreachable',
        'info',
        `separators: the empty separator means "hard cut", so the ${next.separators.length - emptySeparator - 1} entr(ies) after it are never reached.`,
        'chunk',
        { position: emptySeparator, separators: next.separators },
      ),
    );
  }

  return { config: next, diagnostics };
}

// ---------------------------------------------------------------------------
// Plan -> Chunk
// ---------------------------------------------------------------------------

interface DocContext {
  doc: ParsedDocument;
  blocks: DocumentBlock[];
  /** `maxEnd[i]` = the furthest `charEnd` among blocks 0..i, so it never decreases. */
  maxEnd: number[];
  headings: DocumentBlock[];
  sectionById: Map<string, DocumentSection>;
}

function buildContext(doc: ParsedDocument): DocContext {
  const blocks = [...doc.blocks].sort((a, b) => a.charStart - b.charStart || a.charEnd - b.charEnd);
  const maxEnd: number[] = new Array(blocks.length);
  let running = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < blocks.length; i += 1) {
    running = Math.max(running, blocks[i].charEnd);
    maxEnd[i] = running;
  }
  return {
    doc,
    blocks,
    maxEnd,
    headings: blocks.filter((b) => b.type === 'heading' || b.type === 'title'),
    sectionById: new Map(flattenSections(doc.sections).map((s) => [s.id, s])),
  };
}

/**
 * Every block whose [charStart,charEnd) overlaps the chunk span, in reading
 * order. The search uses the running maximum of `charEnd` rather than the
 * previous block's end, so a long block (a table, a code listing) that starts
 * well before the span and encloses shorter blocks is still found.
 */
function blocksForSpan(ctx: DocContext, start: number, end: number): DocumentBlock[] {
  const { blocks, maxEnd } = ctx;
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (maxEnd[mid] <= start) lo = mid + 1;
    else hi = mid;
  }

  const out: DocumentBlock[] = [];
  for (let i = lo; i < blocks.length && blocks[i].charStart < end; i += 1) {
    const block = blocks[i];
    if (block.charEnd > start && block.charStart < end) out.push(block);
  }
  return out.sort((a, b) => a.order - b.order);
}

/** The nearest heading block at or before `start`, used when no section resolved. */
function headingBefore(headings: DocumentBlock[], start: number): DocumentBlock | undefined {
  let lo = 0;
  let hi = headings.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (headings[mid].charStart <= start) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? headings[lo - 1] : undefined;
}

function buildChunk(ctx: DocContext, config: ChunkingConfig, plan: ChunkPlan, index: number): Chunk {
  const { doc } = ctx;
  const raw = doc.text.slice(plan.charStart, plan.charEnd);
  const body = config.stripWhitespace ? collapseWhitespace(raw) : raw;
  const text = plan.headingPrefix ? `${plan.headingPrefix}\n\n${body}` : body;

  const blocks = blocksForSpan(ctx, plan.charStart, plan.charEnd);
  const paged = blocks.filter((b) => b.page !== undefined);
  const page = paged.length > 0 ? paged[0].page : undefined;
  const lastPage = paged.length > 0 ? paged[paged.length - 1].page : undefined;
  const pageEnd = lastPage !== undefined && lastPage !== page ? lastPage : undefined;

  const section = plan.sectionId ? ctx.sectionById.get(plan.sectionId) : undefined;
  const heading = section
    ? section.title
    : (() => {
        const block = headingBefore(ctx.headings, plan.charStart);
        return block ? excerpt(block.text, 160) : undefined;
      })();

  const { metadata, provenance } = buildChunkMetadata({
    doc,
    sectionId: plan.sectionId,
    page,
    pageEnd,
    heading,
  });

  return {
    id: derivedId('chunk', doc.id, index),
    index,
    documentId: doc.id,
    documentName: doc.name,
    text,
    charStart: plan.charStart,
    charEnd: plan.charEnd,
    characters: text.length,
    estimatedTokens: estimateTokens(text),
    blockIds: blocks.map((b) => b.id),
    sectionId: plan.sectionId,
    metadata,
    metadataProvenance: provenance,
    overlapPrevChars: 0,
    overlapNextChars: 0,
    strategy: config.strategy,
    diagnostics: [],
  };
}

/**
 * Merge undersized chunks forward/backward where it is safe: same section, and
 * the result still under the hard ceiling. Anything that cannot be merged is
 * kept and reported rather than dropped.
 */
function applyMinSizeMerging(plans: ChunkPlan[], budget: SizeBudget): { plans: ChunkPlan[]; merges: number } {
  const out: ChunkPlan[] = [];
  let merges = 0;
  const sameSection = (a: ChunkPlan, b: ChunkPlan): boolean => (a.sectionId ?? null) === (b.sectionId ?? null);

  for (const plan of plans) {
    const prev = out[out.length - 1];
    const length = plan.charEnd - plan.charStart;
    if (prev && length < budget.minChars && sameSection(prev, plan)) {
      const end = Math.max(prev.charEnd, plan.charEnd);
      if (end - prev.charStart <= budget.maxChars) {
        prev.charEnd = end;
        merges += 1;
        continue;
      }
    }
    out.push({ ...plan });
  }

  // The first chunk has no predecessor, so it merges forward instead.
  if (out.length >= 2) {
    const [first, second] = out;
    const end = Math.max(first.charEnd, second.charEnd);
    if (
      first.charEnd - first.charStart < budget.minChars &&
      sameSection(first, second) &&
      end - first.charStart <= budget.maxChars
    ) {
      second.charStart = Math.min(first.charStart, second.charStart);
      second.charEnd = end;
      second.headingPrefix = first.headingPrefix ?? second.headingPrefix;
      out.shift();
      merges += 1;
    }
  }

  return { plans: out, merges };
}

/**
 * A document from a parser that dropped `text`, `blocks` or `sections` would
 * otherwise throw and take the whole corpus down with it. Repair the shape,
 * chunk what is there, and say what was missing instead of failing silently.
 */
function repairDocument(doc: ParsedDocument): { doc: ParsedDocument; missing: string[] } {
  const missing: string[] = [];
  if (typeof doc.text !== 'string') missing.push('text');
  if (!Array.isArray(doc.blocks)) missing.push('blocks');
  if (!Array.isArray(doc.sections)) missing.push('sections');
  if (missing.length === 0) return { doc, missing };
  return {
    doc: {
      ...doc,
      text: typeof doc.text === 'string' ? doc.text : '',
      blocks: Array.isArray(doc.blocks) ? doc.blocks : [],
      sections: Array.isArray(doc.sections) ? doc.sections : [],
    },
    missing,
  };
}

function chunkOneDocument(
  input: ParsedDocument,
  config: ChunkingConfig,
): { chunks: Chunk[]; diagnostics: Diagnostic[] } {
  const { doc, missing } = repairDocument(input);
  const budget = resolveSizeBudget(config);
  const planner = PLANNERS[config.strategy];
  const planned = planner(doc, config, budget);
  const diagnostics = [...planned.diagnostics];

  if (missing.length > 0) {
    diagnostics.push(
      diagnostic(
        'chunk.malformed_document',
        'warn',
        `Document "${doc.name}" is missing ${missing.join(', ')}; chunking continued with empty values for those fields.`,
        'chunk',
        { documentId: doc.id, missing },
      ),
    );
  }

  // The structure strategy has already decided section attribution, including
  // deciding that some text belongs to no section; don't second-guess it.
  const flatSections = config.strategy === 'structure' ? [] : flattenSections(doc.sections);
  const resolved = planned.plans.map((plan) => ({
    ...plan,
    sectionId: plan.sectionId ?? sectionForSpan(flatSections, plan.charStart, plan.charEnd)?.id,
  }));

  const { plans } = applyMinSizeMerging(resolved, budget);
  const kept = plans.filter((plan) => doc.text.slice(plan.charStart, plan.charEnd).trim().length > 0);

  const ctx = buildContext(doc);
  const chunks = kept.map((plan, i) => buildChunk(ctx, config, plan, i));

  for (let i = 1; i < chunks.length; i += 1) {
    const prev = chunks[i - 1];
    const current = chunks[i];
    const shared = Math.max(0, Math.min(prev.charEnd, current.charEnd) - current.charStart);
    current.overlapPrevChars = shared;
    prev.overlapNextChars = shared;
  }

  const unit = unitLabel(config);
  let belowMin = 0;
  let overMax = 0;
  for (const chunk of chunks) {
    const size = config.unit === 'tokens' ? chunk.estimatedTokens : chunk.characters;
    if (size < config.minChunkSize) {
      belowMin += 1;
      chunk.diagnostics.push(
        diagnostic(
          'chunk.below_min_size',
          'info',
          `Chunk ${chunk.id} is ${size} ${unit}, below the minimum of ${config.minChunkSize}, and could not be merged with a neighbour.`,
          'chunk',
          { chunkId: chunk.id, size, minChunkSize: config.minChunkSize, unit: config.unit },
        ),
      );
    }
    if (size > config.maxChunkSize) {
      overMax += 1;
      chunk.diagnostics.push(
        diagnostic(
          'chunk.exceeds_max_size',
          'warn',
          `Chunk ${chunk.id} is ${size} ${unit}, above the maximum of ${config.maxChunkSize}. It was kept intact rather than truncated.`,
          'chunk',
          { chunkId: chunk.id, size, maxChunkSize: config.maxChunkSize, unit: config.unit },
        ),
      );
    }
  }

  // The document name leads these summaries so that two documents with the same
  // counts do not collapse into one diagnostic id in the execution trace.
  if (belowMin > 0) {
    diagnostics.push(
      diagnostic(
        'chunk.below_min_size',
        'info',
        `"${doc.name}": ${belowMin} of ${chunks.length} chunks are below the minimum size of ${config.minChunkSize} ${unit}; merging was blocked by a section boundary or the maximum size.`,
        'chunk',
        { documentId: doc.id, belowMin, chunks: chunks.length, minChunkSize: config.minChunkSize },
      ),
    );
  }
  if (overMax > 0) {
    diagnostics.push(
      diagnostic(
        'chunk.exceeds_max_size',
        'warn',
        `"${doc.name}": ${overMax} of ${chunks.length} chunks exceed the maximum size of ${config.maxChunkSize} ${unit}. Nothing was truncated — raise the maximum or change strategy.`,
        'chunk',
        { documentId: doc.id, overMax, chunks: chunks.length, maxChunkSize: config.maxChunkSize },
      ),
    );
  }
  if (chunks.length === 0 && doc.text.trim().length > 0) {
    diagnostics.push(
      diagnostic('chunk.empty_result', 'warn', `Chunking produced no chunks for "${doc.name}".`, 'chunk', {
        documentId: doc.id,
        strategy: config.strategy,
        characters: doc.text.length,
      }),
    );
  }

  return { chunks, diagnostics };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function chunkDocument(doc: ParsedDocument, config: ChunkingConfig): ChunkSet {
  return chunkDocuments([doc], config);
}

export function chunkDocuments(docs: ParsedDocument[], config: ChunkingConfig): ChunkSet {
  const startedAt = nowMs();
  const { config: resolvedConfig, diagnostics } = normalizeChunkingConfig(config);

  const chunks: Chunk[] = [];
  const seenIds = new Set<string>();
  const collidingDocuments = new Set<string>();
  for (const doc of docs) {
    const result = chunkOneDocument(doc, resolvedConfig);
    diagnostics.push(...result.diagnostics);
    // Ids stay per-document (`chunk_<documentId>-<n>`) so they survive
    // re-ordering; only `index` is global.
    for (const chunk of result.chunks) {
      let id = chunk.id;
      if (seenIds.has(id)) {
        // Two documents sharing an id would otherwise produce colliding chunk
        // ids, and a vector store keyed on them would drop half the corpus.
        collidingDocuments.add(chunk.documentId);
        let copy = 2;
        while (seenIds.has(`${id}-${copy}`)) copy += 1;
        id = `${id}-${copy}`;
      }
      seenIds.add(id);
      // Per-chunk diagnostics name the chunk they belong to, so they follow the
      // rename rather than pointing at an id that no longer exists.
      const chunkDiagnostics =
        id === chunk.id
          ? chunk.diagnostics
          : chunk.diagnostics.map((d) => ({
              ...d,
              message: d.message.replace(chunk.id, id),
              detail: d.detail ? { ...d.detail, chunkId: id } : d.detail,
            }));
      chunks.push({ ...chunk, id, index: chunks.length, diagnostics: chunkDiagnostics });
    }
  }

  if (collidingDocuments.size > 0) {
    diagnostics.push(
      diagnostic(
        'chunk.duplicate_document_id',
        'warn',
        `${collidingDocuments.size} document id(s) appear more than once in this corpus; the repeated chunks were given suffixed ids so nothing is overwritten downstream.`,
        'chunk',
        { documentIds: [...collidingDocuments] },
      ),
    );
  }

  return {
    chunks,
    stats: computeChunkStats(chunks, resolvedConfig),
    config: resolvedConfig,
    diagnostics,
    durationMs: Math.round((nowMs() - startedAt) * 100) / 100,
  };
}
