/**
 * RAGLab distinguishes three *kinds* of knowledge about a document. Conflating
 * them is one of the most common sources of silent RAG bugs, so the distinction
 * is encoded in the type system rather than left to convention.
 *
 *  - `extracted` — read directly out of the file. Page numbers, raw text runs,
 *    glyph coordinates, PDF info-dictionary fields. High trust.
 *  - `inferred`  — guessed by RAGLab from layout/markup heuristics. Titles,
 *    heading levels, section boundaries, language. ALWAYS carries a confidence
 *    and a detector name, because it is frequently wrong.
 *  - `assigned`  — supplied by the application or the user. tenantId,
 *    accessLevel, department, version. Trustworthy as configuration, but it
 *    says nothing about the document's actual contents.
 */
export type ProvenanceKind = 'extracted' | 'inferred' | 'assigned';

export interface Provenance {
  kind: ProvenanceKind;
  /** 0..1. Only meaningful for `inferred`; use 1 for `extracted`/`assigned`. */
  confidence: number;
  /** Which heuristic or source produced this, e.g. `markdown-atx-heading`. */
  detector: string;
}

/** A value carried together with how RAGLab came to believe it. */
export interface Attributed<T> {
  value: T;
  provenance: Provenance;
}

export const extracted = <T>(value: T, detector: string): Attributed<T> => ({
  value,
  provenance: { kind: 'extracted', confidence: 1, detector },
});

export const inferred = <T>(value: T, confidence: number, detector: string): Attributed<T> => ({
  value,
  provenance: { kind: 'inferred', confidence, detector },
});

export const assigned = <T>(value: T, detector = 'user'): Attributed<T> => ({
  value,
  provenance: { kind: 'assigned', confidence: 1, detector },
});
