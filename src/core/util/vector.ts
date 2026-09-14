export function dot(a: number[], b: number[]): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) s += a[i] * b[i];
  return s;
}

export function norm(a: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * a[i];
  return Math.sqrt(s);
}

/** Cosine similarity in [-1, 1]. Returns 0 when either vector is degenerate. */
export function cosine(a: number[], b: number[]): number {
  const na = norm(a);
  const nb = norm(b);
  if (na === 0 || nb === 0) return 0;
  return dot(a, b) / (na * nb);
}

/** Cosine on pre-normalized vectors — just the dot product. */
export const cosineNormalized = dot;

export function l2Normalize(a: number[]): number[] {
  const n = norm(a);
  if (n === 0) return a.slice();
  return a.map((x) => x / n);
}

/**
 * Map cosine similarity from [-1, 1] into [0, 1] so thresholds behave
 * intuitively in the UI. RAGLab always displays this rescaled value and labels
 * it "similarity" rather than "cosine".
 */
export const toUnitScore = (cos: number): number => Math.max(0, Math.min(1, (cos + 1) / 2));
