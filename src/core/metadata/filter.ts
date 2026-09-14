/**
 * The filtering engine. Same semantics everywhere — the funnel preview, the
 * in-memory store and the Pinecone adapter's local re-check all call these
 * functions, so a filter cannot mean one thing in the UI and another in the
 * store. The rules that surprise people, stated once:
 *
 *  - `eq`/`ne`/`in`/`nin` compare *trimmed text, case-sensitively*. `tenantId`
 *    and `accessLevel` are access controls; `HR` must never quietly equal `hr`,
 *    and `"0123"` must never equal `123`.
 *  - `contains`/`startsWith` are case-insensitive, because they are search
 *    affordances rather than access controls.
 *  - `ne`/`nin` are strict negations: a chunk that has no such field *passes*
 *    them. Some vector stores instead treat a missing field as non-matching, so
 *    pair them with `exists` when that difference matters.
 *  - An array-valued field (`sectionPath`) matches when *any* element matches.
 *  - `gt`/`gte`/`lt`/`lte` order numbers, or ISO dates when neither side is a
 *    number. Anything else is not orderable and matches nothing.
 *  - `exists`/`notExists` treat blank strings, empty arrays and empty objects
 *    as absent — exactly what `flattenMetadata` sends to a store.
 */
import type {
  ChunkMetadata,
  Diagnostic,
  FilterOperator,
  FilterValue,
  MetadataFilter,
  MetadataFilterClause,
} from '@/core/types';
import { diagnostic, KNOWN_METADATA_FIELDS } from '@/core/types';
import { excerpt } from '@/core/util/text';

/** Operators that order their operands; everything else compares as text. */
const ORDERING_OPS = new Set<FilterOperator>(['gt', 'gte', 'lt', 'lte']);
const LIST_OPS = new Set<FilterOperator>(['in', 'nin']);
const VALUELESS_OPS = new Set<FilterOperator>(['exists', 'notExists']);

/** Fields RAGLab populates itself; anything else is assumed to be a custom key. */
const RECOGNIZED_FIELDS = new Set<string>([
  ...KNOWN_METADATA_FIELDS,
  'pageEnd',
  'sectionPath',
  'createdAt',
  'custom',
]);

// ---------------------------------------------------------------------------
// Field access
// ---------------------------------------------------------------------------

/** Resolves a dotted path, including `custom.x` (custom keys may contain dots). */
export function getMetadataField(m: ChunkMetadata, field: string): unknown {
  if (typeof field !== 'string' || !m || typeof m !== 'object') return undefined;
  const segments = field
    .split('.')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) return undefined;

  if (segments[0] === 'custom') {
    if (segments.length === 1) return m.custom;
    return m.custom?.[segments.slice(1).join('.')];
  }

  let cursor: unknown = m;
  for (const segment of segments) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

// ---------------------------------------------------------------------------
// Value coercion
// ---------------------------------------------------------------------------

/** Every comparable string a field value offers — arrays contribute each element. */
function comparableStrings(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.flatMap((entry) => comparableStrings(entry));
  if (typeof value === 'string') return [value.trim()];
  if (typeof value === 'number') return Number.isFinite(value) ? [String(value)] : [];
  if (typeof value === 'boolean') return [String(value)];
  return [];
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return Number.NaN;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : Number.NaN;
  }
  // A one-element array is an unambiguous quantity; anything longer is not.
  if (Array.isArray(value) && value.length === 1) return toNumber(value[0]);
  return Number.NaN;
}

/**
 * ISO-8601-ish date literal (`2024-05-01`, `2024-05-01T09:30:00Z`). Deliberately
 * narrow: `Date.parse` accepts implementation-defined junk like `"March"`, and
 * an ordering filter that silently reinterprets a version string as a date is
 * worse than one that admits it cannot compare.
 */
const ISO_DATE = /^\d{4}-\d{2}(-\d{2})?([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Milliseconds for an ISO-ish date literal, `NaN` for anything else. */
function toTimestamp(value: unknown): number {
  const candidates = comparableStrings(value);
  if (candidates.length !== 1) return Number.NaN;
  const text = candidates[0];
  if (!ISO_DATE.test(text)) return Number.NaN;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

/** True when a value can take part in `gt`/`gte`/`lt`/`lte` at all. */
function isOrderable(value: unknown): boolean {
  return !Number.isNaN(toNumber(value)) || !Number.isNaN(toTimestamp(value));
}

/** `in`/`nin` take a list; a bare scalar is read as a one-element list. */
function literalList(expected: FilterValue): Array<string | number | boolean> {
  return Array.isArray(expected) ? expected : [expected];
}

/** Present means "a store would report this field as set" — empties do not count. */
function hasValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((entry) => hasValue(entry));
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

function equalsScalar(actual: unknown, expected: string | number | boolean): boolean {
  const target = String(expected).trim();
  return comparableStrings(actual).some((candidate) => candidate === target);
}

function equalsValue(actual: unknown, expected: FilterValue): boolean {
  if (Array.isArray(expected)) return expected.some((entry) => equalsScalar(actual, entry));
  return equalsScalar(actual, expected);
}

function substringMatch(actual: unknown, expected: FilterValue, mode: 'contains' | 'startsWith'): boolean {
  // A list of needles is an OR, matching `in`. Joining them into one string
  // would build a needle ("hr finance") that cannot match anything.
  const needles = literalList(expected)
    .map((entry) => String(entry).trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  if (needles.length === 0) return false;
  const haystacks = comparableStrings(actual).map((candidate) => candidate.toLowerCase());
  return needles.some((needle) =>
    haystacks.some((hay) => (mode === 'contains' ? hay.includes(needle) : hay.startsWith(needle))),
  );
}

/**
 * Ordering comparison over numbers, falling back to ISO dates when *neither*
 * side is numeric — `createdAt >= 2024-01-01` is the obvious thing to ask of a
 * corpus, and coercing it through `Number` would silently match nothing.
 * Anything else (a version string, a department) is not orderable and returns
 * false; `validateFilter` reports that rather than leaving it silent.
 */
function compareOrdered(actual: unknown, expected: FilterValue, op: FilterOperator): boolean {
  let a = toNumber(actual);
  let b = toNumber(expected);
  if (Number.isNaN(a) || Number.isNaN(b)) {
    a = toTimestamp(actual);
    b = toTimestamp(expected);
  }
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  switch (op) {
    case 'gt':
      return a > b;
    case 'gte':
      return a >= b;
    case 'lt':
      return a < b;
    default:
      return a <= b;
  }
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function matchesClause(m: ChunkMetadata, clause: MetadataFilterClause): boolean {
  const actual = getMetadataField(m, clause.field);

  if (clause.op === 'exists') return hasValue(actual);
  if (clause.op === 'notExists') return !hasValue(actual);

  // An incomplete clause matches nothing rather than everything; validateFilter
  // reports it so the UI can explain the empty result set.
  if (clause.value === undefined) return false;
  const expected = clause.value;

  switch (clause.op) {
    case 'eq':
      return equalsValue(actual, expected);
    case 'ne':
      return !equalsValue(actual, expected);
    case 'in':
      return literalList(expected).some((entry) => equalsScalar(actual, entry));
    // Strict negation of `in`, including for a bare scalar: "not in [Finance]"
    // that excluded *everything* would be a silent, corpus-wide outage.
    case 'nin':
      return !literalList(expected).some((entry) => equalsScalar(actual, entry));
    case 'contains':
      return substringMatch(actual, expected, 'contains');
    case 'startsWith':
      return substringMatch(actual, expected, 'startsWith');
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return compareOrdered(actual, expected, clause.op);
    // An operator RAGLab does not implement must not fall through to some other
    // comparison; it matches nothing, and validateFilter says why.
    default:
      return false;
  }
}

function activeClauses(filter: MetadataFilter): MetadataFilterClause[] {
  const clauses = Array.isArray(filter?.clauses) ? filter.clauses : [];
  return clauses.filter((clause) => clause && clause.enabled);
}

export function matchesFilter(m: ChunkMetadata, filter: MetadataFilter): boolean {
  const clauses = activeClauses(filter);
  // An empty (or fully disabled) filter is not a filter: it keeps everything,
  // for both combinators. `or` over zero clauses must not mean "reject all".
  if (clauses.length === 0) return true;
  return filter.combinator === 'or'
    ? clauses.some((clause) => matchesClause(m, clause))
    : clauses.every((clause) => matchesClause(m, clause));
}

/**
 * Partitions items so the retrieval funnel can report exact counts — a chunk
 * that was filtered out is a very different story from one that scored badly.
 */
export function applyFilter<T extends { metadata: ChunkMetadata }>(
  items: T[],
  filter: MetadataFilter,
  enabled: boolean,
): { kept: T[]; removed: T[] } {
  const list = Array.isArray(items) ? items : [];
  if (!enabled || activeClauses(filter).length === 0) return { kept: [...list], removed: [] };

  const kept: T[] = [];
  const removed: T[] = [];
  for (const item of list) {
    if (matchesFilter(item?.metadata, filter)) kept.push(item);
    else removed.push(item);
  }
  return { kept, removed };
}

// ---------------------------------------------------------------------------
// Description
// ---------------------------------------------------------------------------

const OP_LABEL: Record<FilterOperator, string> = {
  eq: '=',
  ne: '!=',
  in: 'in',
  nin: 'not in',
  contains: 'contains',
  startsWith: 'starts with',
  exists: 'is set',
  notExists: 'is not set',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

function formatValue(value: FilterValue | undefined): string {
  if (value === undefined) return '?';
  if (Array.isArray(value)) return `[${value.map((entry) => String(entry)).join(', ')}]`;
  // Rendered rather than elided: `department = ""` reads as the mistake it is,
  // where `department = ` reads as a rendering glitch.
  if (typeof value === 'string' && value.trim().length === 0) return '""';
  return String(value);
}

export function describeFilter(filter: MetadataFilter): string {
  const clauses = activeClauses(filter);
  if (clauses.length === 0) return 'no filter';

  const joiner = filter.combinator === 'or' ? ' OR ' : ' AND ';
  return clauses
    .map((clause) => {
      const field = (typeof clause.field === 'string' ? clause.field.trim() : '') || '(no field)';
      const op = OP_LABEL[clause.op] ?? clause.op;
      if (VALUELESS_OPS.has(clause.op)) return `${field} ${op}`;
      return `${field} ${op} ${formatValue(clause.value)}`;
    })
    .join(joiner);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function clauseDetail(clause: MetadataFilterClause): Record<string, unknown> {
  return {
    clauseId: clause.id,
    // The field name is user-typed, never document text — but it is still
    // untrusted input, so it is capped before it reaches a diagnostic.
    field: excerpt(typeof clause.field === 'string' ? clause.field : '', 60),
    op: clause.op,
    enabled: clause.enabled,
  };
}

/** A value the user has not actually supplied yet: absent, or blank text. */
function isBlankValue(value: FilterValue | undefined): boolean {
  if (value === undefined || value === null) return true;
  return typeof value === 'string' && value.trim().length === 0;
}

/**
 * Static validation only. Whether a field exists *across the corpus*, and
 * whether its values are numeric, needs the chunks — which this signature does
 * not receive. So unknown fields are reported as information rather than as
 * errors, and ordering operators are checked against the literal the user
 * typed, not against the data. `discoverFields` is the counterpart that can
 * answer the corpus-level question.
 *
 * Disabled clauses are validated too (with `enabled: false` in the detail), so
 * a broken clause is visible before it is switched on.
 */
export function validateFilter(filter: MetadataFilter): Diagnostic[] {
  const out: Diagnostic[] = [];
  const clauses = Array.isArray(filter?.clauses) ? filter.clauses : [];

  for (const clause of clauses) {
    if (!clause) continue;
    const raw = typeof clause.field === 'string' ? clause.field.trim() : '';
    const field = excerpt(raw, 60);
    const detail = clauseDetail(clause);
    const op = OP_LABEL[clause.op] ?? String(clause.op);

    if (raw.length === 0) {
      out.push(
        diagnostic(
          'metadata.filter_missing_field',
          'error',
          `Clause ${clause.id} has no field name, so it cannot be evaluated.`,
          'metadata',
          detail,
        ),
      );
      continue;
    }

    if (!(clause.op in OP_LABEL)) {
      out.push(
        diagnostic(
          'metadata.filter_unknown_operator',
          'error',
          `"${field}" uses operator "${excerpt(String(clause.op), 30)}", which RAGLab does not implement; the clause matches nothing.`,
          'metadata',
          detail,
        ),
      );
      continue;
    }

    const needsValue = !VALUELESS_OPS.has(clause.op);
    if (needsValue && isBlankValue(clause.value)) {
      out.push(
        diagnostic(
          'metadata.filter_missing_value',
          'error',
          `"${field} ${op}" needs a value; without one the clause matches ${
            clause.op === 'ne' || clause.op === 'nin' ? 'everything' : 'nothing'
          }.`,
          'metadata',
          detail,
        ),
      );
    } else if (LIST_OPS.has(clause.op)) {
      if (!Array.isArray(clause.value)) {
        out.push(
          diagnostic(
            'metadata.filter_value_not_array',
            'warn',
            `"${field} ${op}" expects a list of values; the single value given is read as a one-element list.`,
            'metadata',
            { ...detail, valueType: typeof clause.value },
          ),
        );
      } else if (clause.value.length === 0) {
        out.push(
          diagnostic(
            'metadata.filter_empty_value_list',
            'warn',
            `"${field} ${op} []" has an empty list, so it ${
              clause.op === 'in' ? 'matches nothing' : 'matches everything'
            }.`,
            'metadata',
            detail,
          ),
        );
      }
    } else if (ORDERING_OPS.has(clause.op) && !isOrderable(clause.value)) {
      out.push(
        diagnostic(
          'metadata.filter_non_numeric_value',
          'warn',
          `"${field} ${op} ${excerpt(formatValue(clause.value), 40)}" compares numbers or ISO dates, and that value is neither; the clause will never match.`,
          'metadata',
          detail,
        ),
      );
    }

    // Custom fields are legitimate and unknowable in advance, so an unfamiliar
    // name is information, never an error.
    const segments = raw.split('.');
    const isNamespacedCustom = segments[0] === 'custom' && segments.length > 1;
    if (isNamespacedCustom) {
      out.push(
        diagnostic(
          'metadata.filter_unknown_field',
          'info',
          `"${field}" is a user-defined field. RAGLab cannot confirm it exists until the chunks are built.`,
          'metadata',
          detail,
        ),
      );
    } else if (!RECOGNIZED_FIELDS.has(segments[0])) {
      out.push(
        diagnostic(
          'metadata.filter_unknown_field',
          'info',
          `"${field}" is not a built-in RAGLab field. It will only match chunks carrying a custom field with that name.`,
          'metadata',
          detail,
        ),
      );
    }
  }

  return out;
}
