/**
 * Metadata derivation, flattening and filtering.
 *
 * Metadata is what makes retrieval safe (tenant isolation, access level) and
 * what makes it explainable (section, page, version) — so every field RAGLab
 * emits is paired with a record of whether it was extracted, inferred or
 * assigned.
 */
export { buildChunkMetadata } from './build';
export type { BuildChunkMetadataArgs, BuiltChunkMetadata } from './build';

export { flattenMetadata, unflattenMetadata, CUSTOM_PREFIX } from './flatten';

export {
  getMetadataField,
  matchesFilter,
  applyFilter,
  describeFilter,
  validateFilter,
} from './filter';

export { discoverFields } from './discover';
export type { DiscoveredField } from './discover';
