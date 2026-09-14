import type {
  Chunk,
  Diagnostic,
  ExecutionTrace,
  ExperimentConfig,
  RetrievalRun,
  RetrievedChunk,
  TraceEvent,
  TraceStage,
} from '@/core/types';
import { diagnostic } from '@/core/types';
import { maskSecret } from '@/core/security/sanitize';
import { seqId, runId } from '@/core/util/ids';
import { excerpt } from '@/core/util/text';
import { charactersToTokens } from '@/core/util/tokens';

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

/**
 * `Date.now()` is wall-clock: an NTP correction, a DST change or a user editing
 * the system clock mid-run can make it jump backwards, which shows up as a
 * negative duration on a timeline that is supposed to be measured evidence.
 * `performance.now()` is monotonic and sub-millisecond, so it is preferred —
 * but it is absent in a few JS runtimes (some worker/edge sandboxes), hence the
 * guarded fallback rather than a bare call.
 */
function monotonicNow(): number {
  const perf = typeof globalThis !== 'undefined' ? globalThis.performance : undefined;
  if (perf && typeof perf.now === 'function') return perf.now();
  return Date.now();
}

/**
 * 2001-09-09. Any millisecond value below this is not a wall-clock timestamp,
 * so a caller passing it must mean a reading of the monotonic clock instead.
 * Guessing wrong in either direction would produce offsets off by decades.
 */
const EPOCH_FLOOR_MS = 1_000_000_000_000;

interface Origin {
  /** Wall-clock instant the trace is reported to have started at. */
  epochMs: number;
  /** Monotonic-clock reading that `tOffsetMs` counts from. */
  monoMs: number;
}

function resolveOrigin(startedAtMs?: number): Origin {
  const nowEpoch = Date.now();
  const nowMono = monotonicNow();
  if (startedAtMs === undefined || !Number.isFinite(startedAtMs) || startedAtMs <= 0) {
    return { epochMs: nowEpoch, monoMs: nowMono };
  }
  if (startedAtMs < EPOCH_FLOOR_MS) {
    // Treated as a monotonic reading taken earlier by the caller.
    const elapsed = Math.max(0, nowMono - startedAtMs);
    return { epochMs: nowEpoch - elapsed, monoMs: startedAtMs };
  }
  // An epoch timestamp. The monotonic clock has an unrelated origin, so the two
  // are aligned by elapsed time rather than by subtracting the values.
  const elapsed = Math.max(0, nowEpoch - startedAtMs);
  return { epochMs: startedAtMs, monoMs: nowMono - elapsed };
}

const round = (ms: number): number => Math.round(ms * 100) / 100;

/**
 * A pathological run (a long document re-parsed repeatedly) can raise the same
 * diagnostic thousands of times. The recorder dedupes, then hard-caps, and says
 * so rather than silently dropping the tail.
 */
const MAX_DIAGNOSTICS = 300;

/**
 * An experiment lives as long as its tab, and every query appends events, so the
 * timeline is bounded rather than allowed to grow without limit. The *newest*
 * events are kept, because the question a developer asks of this page is "what
 * did the run I just started do"; the count of dropped events is reported in
 * `snapshot()` rather than left implicit.
 */
const MAX_EVENTS = 2000;

// ---------------------------------------------------------------------------
// Detail sanitisation
// ---------------------------------------------------------------------------

/**
 * `TraceEvent.detail` is typed as never containing raw document text, and the
 * Execution Trace renders it verbatim, so the recorder enforces that at the
 * point of entry instead of trusting fifteen call sites to remember:
 *
 *  - strings longer than `MAX_DETAIL_STRING` collapse to an excerpt, which is
 *    what stops a chunk, a prompt or a parsed body from landing in the trace
 *    whole;
 *  - substrings shaped like a credential are masked even inside an otherwise
 *    ordinary sentence, because provider errors quote the key they rejected;
 *  - binary payloads are reported by size, never expanded into digits;
 *  - the copy is deep, so nothing the caller does to its own object afterwards
 *    can rewrite a recorded event.
 *
 * This is a backstop, not a guarantee of anonymity: a caller that passes one
 * short sentence of document text still gets that sentence, which is the same
 * allowance `Diagnostic.detail` already makes for excerpts.
 */
const MAX_DETAIL_STRING = 200;
const MAX_DETAIL_ITEMS = 50;
const MAX_DETAIL_DEPTH = 4;

/**
 * Deliberately narrow — the three vendor prefixes RAGLab can actually hold.
 * Matching anything longer and key-shaped would redact the ids and hashes a
 * developer needs in order to read the trace at all.
 */
const SECRET_SHAPED = /(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|pcsk_[A-Za-z0-9_-]{12,})/g;

function sanitizeString(value: string): string {
  const masked = value.replace(SECRET_SHAPED, (match) => maskSecret(match));
  return masked.length > MAX_DETAIL_STRING ? excerpt(masked, MAX_DETAIL_STRING) : masked;
}

function sanitizeValue(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (typeof value === 'string') return sanitizeString(value);
  if (typeof value === 'function') return '[function]';
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (value === null || typeof value !== 'object') return value;

  const obj = value as object;
  // Only the current path, so a config object referenced twice is rendered
  // twice; it is a repeat, not a cycle.
  if (ancestors.has(obj)) return '[circular]';
  if (depth >= MAX_DETAIL_DEPTH) return '[depth limit]';

  if (value instanceof Date) return value.toISOString();
  if (value instanceof RegExp) return value.toString();
  if (value instanceof Error) return Object.freeze({ name: value.name, message: sanitizeString(value.message) });
  // Document bytes. Expanding them would put the file itself in the trace.
  if (ArrayBuffer.isView(value)) {
    return `[${obj.constructor?.name ?? 'TypedArray'} ${(value as ArrayBufferView).byteLength} bytes]`;
  }
  if (value instanceof ArrayBuffer) return `[ArrayBuffer ${value.byteLength} bytes]`;

  ancestors.add(obj);
  try {
    if (Array.isArray(value) || value instanceof Set) {
      const items = Array.isArray(value) ? value : Array.from(value);
      const head: unknown[] = items
        .slice(0, MAX_DETAIL_ITEMS)
        .map((item) => sanitizeValue(item, depth + 1, ancestors));
      if (items.length > MAX_DETAIL_ITEMS) head.push(`… ${items.length - MAX_DETAIL_ITEMS} more items`);
      return Object.freeze(head);
    }
    const out: Record<string, unknown> = {};
    const entries =
      value instanceof Map
        ? Array.from(value.entries()).map(([k, v]) => [typeof k === 'string' ? k : String(k), v] as const)
        : Object.entries(value as Record<string, unknown>);
    for (const [key, entry] of entries) out[key] = sanitizeValue(entry, depth + 1, ancestors);
    return Object.freeze(out);
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * The returned object is the recorder's own: its nested values are frozen, so a
 * consumer holding a snapshot cannot reach back through it and rewrite what was
 * recorded. The top level is left writable so a caller can still extend its own
 * shallow copy.
 */
function sanitizeDetail(detail?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!detail || typeof detail !== 'object') return undefined;
  const ancestors = new Set<object>([detail]);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) out[key] = sanitizeValue(value, 1, ancestors);
  return out;
}

// ---------------------------------------------------------------------------
// TraceRecorder
// ---------------------------------------------------------------------------

/**
 * Collects the execution timeline for one experiment.
 *
 * Every number it reports is measured, never modelled: a stage that was not
 * timed does not appear. The timeline is the artefact that lets a developer say
 * "the embedding step is 80% of this run" instead of guessing.
 *
 * Everything handed to it — event details and diagnostic details alike — is
 * deep-copied and sanitised on the way in (see `sanitizeDetail`), so the trace
 * neither shares mutable state with the pipeline nor carries a document's text
 * or a provider credential into the UI.
 */
export class TraceRecorder {
  private traceId: string;

  private readonly expId: string;

  private origin: Origin;

  private events: TraceEvent[] = [];

  private diagnostics: Diagnostic[] = [];

  private seenDiagnostics = new Set<string>();

  /** Distinct diagnostics refused by the cap, not the number of refused calls. */
  private diagnosticsTruncated = 0;

  private eventsDropped = 0;

  constructor(experimentId: string, startedAtMs?: number) {
    this.expId = experimentId;
    this.traceId = runId('trc');
    this.origin = resolveOrigin(startedAtMs);
  }

  get experimentId(): string {
    return this.expId;
  }

  /** Milliseconds since the recorder's origin. */
  private offsetNow(): number {
    return Math.max(0, monotonicNow() - this.origin.monoMs);
  }

  private append(event: TraceEvent): void {
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      this.events.shift();
      this.eventsDropped += 1;
    }
  }

  /**
   * Starts a stage and returns its `end()` closure. The event is appended only
   * when `end()` runs, so a stage that threw leaves no event claiming to have
   * completed. Calling `end()` twice is a no-op — a duplicated bar on the
   * timeline is worse than a missing one.
   */
  mark(stage: TraceStage, label: string, detail?: Record<string, unknown>): () => void {
    const startOffset = this.offsetNow();
    // Sanitised here rather than in `end()`: `detail` describes the inputs the
    // stage was started with, and a caller that reuses one object across stages
    // would otherwise have every event show its final contents.
    const safeDetail = sanitizeDetail(detail);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const durationMs = Math.max(0, this.offsetNow() - startOffset);
      this.append({
        id: seqId('ev'),
        stage,
        label,
        tOffsetMs: round(startOffset),
        durationMs: round(durationMs),
        status: 'ok',
        ...(safeDetail ? { detail: safeDetail } : {}),
      });
    };
  }

  /**
   * Records a stage that was timed elsewhere (retrieval forwards its own
   * sub-timings here). The duration is taken as given and the event is placed so
   * that it *ends* at the moment it was reported — the true start is unknown to
   * this recorder, and back-dating it is the only placement that cannot claim
   * work happened after it was reported.
   */
  event(
    stage: TraceStage,
    label: string,
    durationMs: number,
    detail?: Record<string, unknown>,
    status: TraceEvent['status'] = 'ok',
  ): void {
    // A caller that reports NaN or a negative duration measured nothing this
    // recorder can vouch for, so the event keeps its place on the timeline with
    // a zero span rather than inventing one.
    const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
    const endOffset = this.offsetNow();
    const safeDetail = sanitizeDetail(detail);
    this.append({
      id: seqId('ev'),
      stage,
      label,
      tOffsetMs: round(Math.max(0, endOffset - safeDuration)),
      durationMs: round(safeDuration),
      status,
      ...(safeDetail ? { detail: safeDetail } : {}),
    });
  }

  /**
   * Collects a diagnostic raised anywhere in the pipeline. Duplicates collapse
   * on stage + code + message, and the detail is copied and sanitised so the
   * trace does not share mutable state with whichever module raised it.
   *
   * A malformed diagnostic is recorded as one rather than dropped: `warn`
   * returns void and has nowhere else to report, and silence about a warning
   * is the one outcome this module cannot afford.
   */
  warn(d: Diagnostic): void {
    const safe: Diagnostic =
      d && typeof d === 'object' && typeof d.code === 'string' && typeof d.message === 'string'
        ? {
            ...d,
            // The id is a React key on the diagnostics list, so it has to exist
            // even when the raiser forgot it.
            id: typeof d.id === 'string' && d.id.length > 0 ? d.id : `${d.stage}:${d.code}`,
            severity: d.severity === 'error' || d.severity === 'warn' ? d.severity : 'info',
            stage: typeof d.stage === 'string' ? d.stage : 'unknown',
            ...(d.detail ? { detail: sanitizeDetail(d.detail) } : {}),
          }
        : diagnostic(
            'trace.malformed_diagnostic',
            'info',
            'A pipeline stage raised a diagnostic without a code and a message, so it is recorded here as an unnamed warning instead of being dropped.',
            'trace',
            { received: sanitizeValue(d, MAX_DETAIL_DEPTH - 1, new Set<object>()) },
          );

    const key = `${safe.stage}|${safe.code}|${safe.message}`;
    if (this.seenDiagnostics.has(key)) return;
    // Counted before the cap so the suppressed total stays a count of *distinct*
    // diagnostics, which is what the note in `snapshot()` claims it is.
    this.seenDiagnostics.add(key);
    if (this.diagnostics.length >= MAX_DIAGNOSTICS) {
      this.diagnosticsTruncated += 1;
      return;
    }
    this.diagnostics.push(safe);
  }

  /**
   * A defensive copy — callers hold the result in React state and must not
   * mutate ours. The arrays and the event/diagnostic objects are fresh; the
   * `detail` payloads inside them were deep-copied and frozen when they were
   * recorded, so the two sides cannot reach each other through them.
   *
   * Events come back in start order rather than completion order, so a stage
   * that wraps another (parse around structure) is drawn before the stage it
   * contains instead of after it.
   */
  snapshot(): ExecutionTrace {
    const events = this.events
      .map((e) => ({
        ...e,
        ...(e.detail ? { detail: { ...e.detail } } : {}),
      }))
      // Array.prototype.sort is stable, so events that start in the same
      // millisecond keep the order they were recorded in.
      .sort((a, b) => a.tOffsetMs - b.tOffsetMs);
    const diagnostics = this.diagnostics.map((d) => ({
      ...d,
      ...(d.detail ? { detail: { ...d.detail } } : {}),
    }));
    if (this.diagnosticsTruncated > 0) {
      diagnostics.push(
        diagnostic(
          'trace.diagnostics_truncated',
          'info',
          `${this.diagnosticsTruncated} further distinct diagnostic${this.diagnosticsTruncated === 1 ? ' was' : 's were'} suppressed after the first ${MAX_DIAGNOSTICS} were collected. Repeats of a diagnostic already listed are not counted here — they collapse into the entry above.`,
          'trace',
          { suppressed: this.diagnosticsTruncated, cap: MAX_DIAGNOSTICS },
        ),
      );
    }
    if (this.eventsDropped > 0) {
      diagnostics.push(
        diagnostic(
          'trace.events_truncated',
          'info',
          `The timeline holds the most recent ${MAX_EVENTS} events; ${this.eventsDropped} earlier ${this.eventsDropped === 1 ? 'event has' : 'events have'} been dropped. Total time below therefore covers the events still held, not the whole life of the experiment.`,
          'trace',
          { dropped: this.eventsDropped, cap: MAX_EVENTS },
        ),
      );
    }
    // The span of recorded work, not the wall-clock age of the recorder: an
    // experiment left idle in a tab for an hour has not spent an hour computing.
    const totalMs = events.reduce((max, e) => Math.max(max, e.tOffsetMs + e.durationMs), 0);
    return {
      id: this.traceId,
      experimentId: this.expId,
      startedAt: new Date(this.origin.epochMs).toISOString(),
      events,
      diagnostics,
      totalMs: round(totalMs),
    };
  }

  /**
   * Clears the timeline for a fresh run and restarts the clock, keeping the
   * experiment id. The trace gets a new id because it is a new run — the old
   * snapshot stays valid for whoever is still holding it.
   */
  reset(): void {
    this.events = [];
    this.diagnostics = [];
    this.seenDiagnostics = new Set<string>();
    this.diagnosticsTruncated = 0;
    this.eventsDropped = 0;
    this.traceId = runId('trc');
    this.origin = resolveOrigin();
  }
}

// ---------------------------------------------------------------------------
// Cross-cutting warnings
// ---------------------------------------------------------------------------

/**
 * A single chunk larger than this stops being a retrieval unit and becomes a
 * document: it crowds out the other topK results and dilutes its own embedding.
 * The number is a model-agnostic rule of thumb, not a limit any model enforces,
 * and the message says so.
 */
const CHUNK_TOKEN_CEILING = 2000;

/**
 * Below roughly a fifth, chunks without a section are usually front matter,
 * tables and page furniture that genuinely sit outside any heading. Above it,
 * the structure heuristic itself is failing and citations will be vague.
 */
const SECTION_COVERAGE_WARN_AT = 0.2;

/**
 * Removing more than nine chunks in ten before the search even runs is either
 * deliberate tenant isolation or a field name that does not exist on the chunks.
 * The warning cannot tell which, so it reports the numbers and says so.
 */
const FILTER_REMOVAL_WARN_AT = 0.9;

/** A configured number only counts when it is finite and positive. */
const positiveOr = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

const percent = (part: number, whole: number): string =>
  whole === 0 ? '0%' : `${((part / whole) * 100).toFixed(1)}%`;

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

const unitLabel = (unit: 'characters' | 'tokens', n: number): string =>
  unit === 'tokens' ? `${n} tokens` : `${n} characters`;

/** Adjectival form, for "the 500-character chunk size". */
const unitAdjective = (unit: 'characters' | 'tokens', n: number): string =>
  `${n}-${unit === 'tokens' ? 'token' : 'character'}`;

const chunkSizeIn = (c: Chunk, unit: 'characters' | 'tokens'): number =>
  unit === 'tokens' ? c.estimatedTokens : c.characters;

const hasSectionMetadata = (c: Chunk): boolean =>
  Boolean(
    c.sectionId ||
      (c.metadata.section && c.metadata.section.trim()) ||
      (c.metadata.sectionPath && c.metadata.sectionPath.length > 0),
  );

/** The score the similarity threshold is actually compared against. */
const thresholdScoreOf = (r: RetrievedChunk): number | null =>
  typeof r.vectorScore === 'number' ? r.vectorScore : null;

function listIndices(chunks: Chunk[], max: number): string {
  const shown = chunks.slice(0, max).map((c) => `#${c.index}`);
  const rest = chunks.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} (+${rest} more)` : shown.join(', ');
}

/**
 * Derives the failure modes that degrade a RAG pipeline without ever throwing.
 * Each one states the numbers it is based on: "some chunks are too big" is not
 * actionable, "7 of 48 chunks exceed 1200 characters, largest 1843" is.
 *
 * Every argument is optional because the Execution Trace renders as soon as an
 * experiment exists — before chunking, before any query.
 */
export function analyzeForWarnings(args: {
  chunks?: Chunk[];
  retrieval?: RetrievalRun;
  config?: ExperimentConfig;
}): Diagnostic[] {
  const out: Diagnostic[] = [];
  const chunks = args.chunks ?? [];
  const { config, retrieval } = args;
  const chunking = config?.chunking;
  // The run's own snapshot is what actually executed; the live config may have
  // been edited since, and warning about a config that never ran would be a lie.
  const retrievalConfig = retrieval?.config ?? config?.retrieval;

  // --- chunk shape -------------------------------------------------------
  if (chunks.length > 0) {
    const unattributed = chunks.filter((c) => !hasSectionMetadata(c));
    if (unattributed.length > 0) {
      const ratio = unattributed.length / chunks.length;
      out.push(
        diagnostic(
          'chunk.missing_section_metadata',
          ratio >= SECTION_COVERAGE_WARN_AT ? 'warn' : 'info',
          `${unattributed.length} of ${chunks.length} chunks (${percent(unattributed.length, chunks.length)}) carry no section metadata, so a citation from ${plural(unattributed.length, 'it', 'them')} can name the document but not the part of it. First: ${listIndices(unattributed, 4)}.`,
          'chunk',
          {
            without: unattributed.length,
            total: chunks.length,
            ratio: Number(ratio.toFixed(4)),
            firstIndices: unattributed.slice(0, 8).map((c) => c.index),
          },
        ),
      );
    }

    // A maximum that is zero, negative or below the target size is not a limit
    // the chunker honours — it raises it before splitting and says so in its own
    // diagnostic — so measuring chunks against it here would accuse the text of
    // a fault that belongs to the configuration.
    const maxIsUsable = chunking
      ? Number.isFinite(chunking.maxChunkSize) &&
        chunking.maxChunkSize > 0 &&
        chunking.maxChunkSize >= chunking.chunkSize
      : false;

    if (chunking && maxIsUsable) {
      const oversized = chunks.filter((c) => chunkSizeIn(c, chunking.unit) > chunking.maxChunkSize);
      if (oversized.length > 0) {
        const largest = oversized.reduce(
          (max, c) => Math.max(max, chunkSizeIn(c, chunking.unit)),
          0,
        );
        out.push(
          diagnostic(
            'chunk.exceeds_max_size',
            'warn',
            `${oversized.length} of ${chunks.length} chunks exceed the configured maximum of ${unitLabel(chunking.unit, chunking.maxChunkSize)} — the largest is ${largest}. Indices: ${listIndices(oversized, 5)}. An unsplittable run of text (a table, a code block, a paragraph with no separator) is the usual cause.`,
            'chunk',
            {
              over: oversized.length,
              total: chunks.length,
              maxChunkSize: chunking.maxChunkSize,
              unit: chunking.unit,
              largest,
              indices: oversized.slice(0, 12).map((c) => c.index),
            },
          ),
        );
      }
    }
  }

  // --- chunking configuration -------------------------------------------
  if (chunking) {
    if (chunking.chunkSize > 0 && chunking.chunkOverlap > 0) {
      const ratio = chunking.chunkOverlap / chunking.chunkSize;
      if (ratio > 0.5) {
        out.push(
          diagnostic(
            'chunk.overlap_exceeds_half',
            ratio >= 1 ? 'error' : 'warn',
            ratio >= 1
              ? `The overlap (${unitLabel(chunking.unit, chunking.chunkOverlap)}) is at least as large as the chunk size (${unitLabel(chunking.unit, chunking.chunkSize)}). A window that carries forward everything it just emitted cannot advance, so this pair cannot be used as written: chunking clamps the overlap before it splits and reports the value it substituted. The chunks you are looking at were not produced with the overlap shown here.`
              : `The overlap of ${unitLabel(chunking.unit, chunking.chunkOverlap)} is ${percent(chunking.chunkOverlap, chunking.chunkSize)} of the ${unitAdjective(chunking.unit, chunking.chunkSize)} chunk size, so every chunk repeats that much of the one before it and the corpus ends up stored, embedded and searched about ${(1 / (1 - ratio)).toFixed(1)}x over. Retrieval will return near-duplicates of the same passage.`,
            'chunk',
            {
              chunkSize: chunking.chunkSize,
              chunkOverlap: chunking.chunkOverlap,
              unit: chunking.unit,
              ratio: Number(ratio.toFixed(4)),
            },
          ),
        );
      }
    }

    const sizeInTokens =
      chunking.unit === 'tokens' ? chunking.chunkSize : charactersToTokens(chunking.chunkSize);
    if (sizeInTokens > CHUNK_TOKEN_CEILING) {
      // How many of these chunks can actually reach the model: the context takes
      // the smaller of topK and maxContextChunks, and is then cut to fit
      // maxContextTokens. Multiplying by topK alone would describe a context the
      // assembler would never build.
      const slots = positiveOr(
        retrievalConfig ? Math.min(retrievalConfig.topK, retrievalConfig.maxContextChunks) : NaN,
        0,
      );
      const tokenBudget = positiveOr(retrievalConfig?.maxContextTokens, 0);
      const wanted = sizeInTokens * slots;
      const budgetNote =
        slots > 0
          ? ` The context takes at most ${slots} ${plural(slots, 'chunk', 'chunks')} (topK ${retrievalConfig?.topK}, maxContextChunks ${retrievalConfig?.maxContextChunks}), so chunks this size ask for about ${wanted} tokens${
              tokenBudget > 0
                ? wanted > tokenBudget
                  ? ` against a ${tokenBudget}-token budget — the assembler will drop or truncate the difference, and which part of a chunk survives is decided by position, not by relevance.`
                  : ` against a ${tokenBudget}-token budget.`
                : '.'
            }`
          : '';
      out.push(
        diagnostic(
          'chunk.size_exceeds_token_ceiling',
          'warn',
          `The chunk target of ${unitLabel(chunking.unit, chunking.chunkSize)} is about ${sizeInTokens} tokens, above the ~${CHUNK_TOKEN_CEILING}-token ceiling RAGLab treats as sane for a single chunk.${budgetNote} The ceiling is a rule of thumb rather than a model limit, and the token count is an estimate (±12% on prose), but a chunk this size mixes several topics into one embedding.`,
          'chunk',
          {
            chunkSize: chunking.chunkSize,
            unit: chunking.unit,
            estimatedTokens: sizeInTokens,
            ceiling: CHUNK_TOKEN_CEILING,
            ...(slots > 0
              ? {
                  contextSlots: slots,
                  estimatedContextTokens: wanted,
                  ...(tokenBudget > 0 ? { maxContextTokens: tokenBudget } : {}),
                }
              : {}),
          },
        ),
      );
    }
  }

  // --- retrieval configuration ------------------------------------------
  if (retrievalConfig) {
    if (chunks.length > 0 && retrievalConfig.topK > chunks.length) {
      out.push(
        diagnostic(
          'retrieval.topk_exceeds_corpus',
          'warn',
          `topK is ${retrievalConfig.topK} but only ${chunks.length} ${plural(chunks.length, 'chunk exists', 'chunks exist')} in this experiment, so retrieval can no longer exclude anything${retrievalConfig.mode === 'keyword' ? ' it matched at all' : ''} — the ranking only orders the corpus, and whatever the context budget happens to reach is what the model sees. A precision number measured under this setting says nothing about retrieval.`,
          'retrieval',
          { topK: retrievalConfig.topK, chunks: chunks.length, mode: retrievalConfig.mode },
        ),
      );
    }

    if (retrievalConfig.rerankEnabled && retrievalConfig.rerankTopN >= retrievalConfig.topK) {
      out.push(
        diagnostic(
          'retrieval.rerank_topn_ineffective',
          'warn',
          `Reranking is enabled with rerankTopN = ${retrievalConfig.rerankTopN} and topK = ${retrievalConfig.topK}, so the rerank stage drops none of the ${retrievalConfig.topK} candidates. It can still reorder them, but it cannot narrow the context — set rerankTopN below topK for it to act as a filter.`,
          'retrieval',
          { rerankTopN: retrievalConfig.rerankTopN, topK: retrievalConfig.topK },
        ),
      );
    }
  }

  // --- the last run ------------------------------------------------------
  if (retrieval) {
    const filterStage = retrieval.funnel.stages.find((s) => s.id === 'metadataFilter');
    const totalStage = retrieval.funnel.stages.find((s) => s.id === 'total');
    if (filterStage?.applied && totalStage && totalStage.count > 0) {
      const ratio = filterStage.removed / totalStage.count;
      if (ratio > FILTER_REMOVAL_WARN_AT) {
        out.push(
          diagnostic(
            'retrieval.metadata_filter_removed_most',
            filterStage.count === 0 ? 'error' : 'warn',
            `The metadata filter (${filterStage.detail || 'no description'}) removed ${filterStage.removed} of ${totalStage.count} chunks — ${percent(filterStage.removed, totalStage.count)} of the corpus — before the search ran, leaving ${filterStage.count} ${plural(filterStage.count, 'candidate', 'candidates')}. ${filterStage.count === 0 ? 'Nothing could be retrieved at all.' : 'If that is not deliberate tenant or department isolation, check the field name and value against the metadata actually present on the chunks.'}`,
            'retrieval',
            {
              removed: filterStage.removed,
              kept: filterStage.count,
              total: totalStage.count,
              ratio: Number(ratio.toFixed(4)),
              filter: filterStage.detail,
            },
          ),
        );
      }
    }

    const threshold = retrieval.config.similarityThreshold;
    if (threshold > 0 && retrieval.config.mode !== 'keyword' && retrieval.results.length > 0) {
      const scored = retrieval.results
        .map(thresholdScoreOf)
        .filter((s): s is number => s !== null);
      const best = scored.length > 0 ? Math.max(...scored) : null;
      if (best !== null && best < threshold) {
        // In hybrid mode a chunk found only by the keyword arm has no similarity
        // to test, so it is not judged by the floor and can still be in context.
        // Claiming the context is empty without checking would be a guess.
        const survivors = retrieval.results.filter((r) => r.includedInContext).length;
        const consequence =
          survivors === 0
            ? 'Every result was excluded from the context, so the answer cannot be grounded in anything.'
            : `${survivors} ${plural(survivors, 'result', 'results')} still reached the context on a keyword match, which carries no similarity for the floor to judge — the context is not empty, but nothing in it was chosen for meaning.`;
        out.push(
          diagnostic(
            'retrieval.no_result_above_threshold',
            survivors === 0 ? 'warn' : 'info',
            `No chunk reached the similarity threshold of ${threshold.toFixed(2)} for "${excerpt(retrieval.query, 60)}" — the best score across ${scored.length} scored ${plural(scored.length, 'candidate', 'candidates')} was ${best.toFixed(3)}, short by ${(threshold - best).toFixed(3)}. ${consequence}`,
            'retrieval',
            {
              threshold,
              bestScore: Number(best.toFixed(4)),
              shortfall: Number((threshold - best).toFixed(4)),
              candidates: scored.length,
              stillInContext: survivors,
            },
          ),
        );
      }
    }

    const highSeverity = retrieval.results
      .map((r) => ({ result: r, findings: r.injectionFindings.filter((f) => f.severity === 'error') }))
      .filter((x) => x.findings.length > 0);
    if (highSeverity.length > 0) {
      const inContext = highSeverity.filter((x) => x.result.includedInContext);
      const first = highSeverity[0];
      const sample = first.findings[0];
      out.push(
        diagnostic(
          'retrieval.injection_high_severity',
          inContext.length > 0 ? 'error' : 'warn',
          `${highSeverity.length} retrieved ${plural(highSeverity.length, 'chunk matches', 'chunks match')} a high-severity prompt-injection pattern${inContext.length > 0 ? `, and ${inContext.length} of them reached the model's context` : ', though none reached the model\'s context'}. Highest-ranked match is #${first.result.rank} in "${first.result.metadata.documentName}" — ${sample.label}: "${excerpt(sample.excerpt, 80)}". The rules are regular expressions, so a document that quotes or explains the attack matches the rule describing it; check the text before treating this as an attack.`,
          'retrieval',
          {
            chunks: highSeverity.length,
            inContext: inContext.length,
            rules: Array.from(new Set(highSeverity.flatMap((x) => x.findings.map((f) => f.ruleId)))),
            topRank: first.result.rank,
            document: first.result.metadata.documentName,
          },
        ),
      );
    }
  }

  return out;
}
