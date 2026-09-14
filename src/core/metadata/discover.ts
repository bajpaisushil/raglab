import type { Chunk } from '@/core/types';
import { flattenMetadata } from './flatten';

/** Enough for autocomplete without turning a high-cardinality field into a wall. */
const MAX_VALUES_PER_FIELD = 50;

export interface DiscoveredField {
  field: string;
  /** Fraction of chunks that carry a non-empty value for this field, 0..1. */
  coverage: number;
  values: { value: string; count: number }[];
}

/**
 * Values are reported verbatim — never truncated — because the filter builder
 * uses them as click-to-filter literals, and a shortened literal would build a
 * clause that silently matches nothing.
 */
function valuesOf(value: unknown): string[] {
  // Array fields (sectionPath) contribute each element separately: that is what
  // a filter on `sectionPath` actually compares against.
  if (Array.isArray(value)) return value.map((entry) => String(entry));
  return [String(value)];
}

/**
 * Reports which metadata fields the corpus actually has, how complete each one
 * is, and what values it takes. Coverage is what turns "filter by section" into
 * an informed choice: a field present on 12% of chunks silently drops the rest.
 *
 * Flattening each chunk first means `custom.*` keys and empty-value handling
 * follow exactly the same rules the vector store will see.
 *
 * Limits worth knowing when reading the result: coverage counts *chunks*, not
 * documents, so one long document can dominate it; `count` is the number of
 * chunks carrying a value, deduplicated within a chunk; and the value list is
 * the `MAX_VALUES_PER_FIELD` most common values, so a high-cardinality field
 * (`heading`, `documentId`) is summarised rather than enumerated.
 */
export function discoverFields(chunks: Chunk[]): DiscoveredField[] {
  const list = Array.isArray(chunks) ? chunks : [];
  const total = list.length;
  if (total === 0) return [];

  const present = new Map<string, number>();
  const counts = new Map<string, Map<string, number>>();

  for (const chunk of list) {
    if (!chunk?.metadata) continue;
    const flat = flattenMetadata(chunk.metadata);
    for (const [field, value] of Object.entries(flat)) {
      present.set(field, (present.get(field) ?? 0) + 1);
      let bucket = counts.get(field);
      if (!bucket) {
        bucket = new Map<string, number>();
        counts.set(field, bucket);
      }
      // A chunk counts once per distinct value, so a sectionPath of
      // ["Policies", "Policies"] does not inflate either entry.
      for (const v of new Set(valuesOf(value))) bucket.set(v, (bucket.get(v) ?? 0) + 1);
    }
  }

  const out: DiscoveredField[] = [];
  for (const [field, chunksWithField] of present) {
    const bucket = counts.get(field) ?? new Map<string, number>();
    const values = [...bucket.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
      .slice(0, MAX_VALUES_PER_FIELD);
    out.push({ field, coverage: chunksWithField / total, values });
  }

  return out.sort((a, b) => b.coverage - a.coverage || a.field.localeCompare(b.field));
}
