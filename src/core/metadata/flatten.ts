import type { ChunkMetadata } from '@/core/types';

export const CUSTOM_PREFIX = 'custom.';

/**
 * The exact scalar surface of {@link ChunkMetadata}. Flattening works from this
 * whitelist rather than from `Object.keys`, so that a caller who hands us an
 * object carrying more than metadata (a whole `Chunk`, say) cannot leak raw
 * document text into a third-party vector store's metadata payload.
 */
const NUMBER_FIELDS = ['page', 'pageEnd'] as const;

const STRING_FIELDS = [
  'documentId',
  'documentName',
  'section',
  'subsection',
  'heading',
  'documentType',
  'language',
  'version',
  'tenantId',
  'department',
  'accessLevel',
  'source',
  'createdAt',
] as const;

/**
 * Compile-time guard: every field of the frozen `ChunkMetadata` must be listed
 * above, or handled explicitly (`sectionPath`, `custom`). If a field is ever
 * added to the type, this fails to compile rather than silently dropping the
 * field on its way to the vector store.
 */
type AssertNever<T extends never> = T;
type _AllFieldsFlattened = AssertNever<
  Exclude<
    keyof ChunkMetadata,
    (typeof STRING_FIELDS)[number] | (typeof NUMBER_FIELDS)[number] | 'sectionPath' | 'custom'
  >
>;

/**
 * Vector stores accept scalars and string arrays only. Anything that is not one
 * of those — or that is empty — is dropped rather than coerced, because a real
 * store treats `""` as *present*, which would make `exists` filters lie.
 */
function scalar(value: unknown): string | number | boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  return undefined;
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => scalar(entry))
      .filter((entry): entry is string | number | boolean => entry !== undefined)
      .map((entry) => String(entry));
  }
  const single = scalar(value);
  return single === undefined ? [] : [String(single)];
}

function asString(value: unknown): string | undefined {
  const s = scalar(value);
  return s === undefined ? undefined : String(s);
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Flattens metadata into the shape a vector store's `metadata` payload accepts:
 * scalars plus `sectionPath` as a string array, and `custom.foo` as a dotted key.
 */
export function flattenMetadata(m: ChunkMetadata): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!m || typeof m !== 'object') return out;

  const source = m as unknown as Record<string, unknown>;

  for (const field of STRING_FIELDS) {
    const v = asString(source[field]);
    if (v !== undefined) out[field] = v;
  }
  for (const field of NUMBER_FIELDS) {
    const v = asNumber(source[field]);
    if (v !== undefined) out[field] = v;
  }

  const path = stringArray(m.sectionPath);
  if (path.length > 0) out.sectionPath = path;

  if (m.custom && typeof m.custom === 'object') {
    for (const [key, value] of Object.entries(m.custom)) {
      const name = key.trim();
      const v = scalar(value);
      if (name.length === 0 || v === undefined) continue;
      out[`${CUSTOM_PREFIX}${name}`] = String(v);
    }
  }

  return out;
}

/** Exact inverse of {@link flattenMetadata}; round-trips any flattened record. */
export function unflattenMetadata(r: Record<string, unknown>): ChunkMetadata {
  const m: ChunkMetadata = { documentId: '', documentName: '' };
  if (!r || typeof r !== 'object') return m;

  m.documentId = asString(r.documentId) ?? '';
  m.documentName = asString(r.documentName) ?? '';

  for (const field of NUMBER_FIELDS) {
    const value = asNumber(r[field]);
    if (value !== undefined) m[field] = value;
  }

  for (const field of STRING_FIELDS) {
    if (field === 'documentId' || field === 'documentName') continue;
    const value = asString(r[field]);
    if (value !== undefined) m[field] = value;
  }

  const path = stringArray(r.sectionPath);
  if (path.length > 0) m.sectionPath = path;

  const custom: Record<string, string> = {};
  for (const [key, value] of Object.entries(r)) {
    if (!key.startsWith(CUSTOM_PREFIX)) continue;
    const name = key.slice(CUSTOM_PREFIX.length).trim();
    const v = asString(value);
    if (name.length === 0 || v === undefined) continue;
    custom[name] = v;
  }
  if (Object.keys(custom).length > 0) m.custom = custom;

  return m;
}
