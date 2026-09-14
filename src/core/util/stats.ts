export function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export const median = (xs: number[]): number => quantile(xs, 0.5);

export function histogram(xs: number[], buckets = 10): { bucketStart: number; bucketEnd: number; count: number }[] {
  if (xs.length === 0) return [];
  const min = Math.min(...xs);
  const max = Math.max(...xs);
  if (min === max) return [{ bucketStart: min, bucketEnd: max, count: xs.length }];
  const width = (max - min) / buckets;
  const out = Array.from({ length: buckets }, (_, i) => ({
    bucketStart: Math.round(min + i * width),
    bucketEnd: Math.round(min + (i + 1) * width),
    count: 0,
  }));
  xs.forEach((x) => {
    const idx = Math.min(buckets - 1, Math.floor((x - min) / width));
    out[idx].count += 1;
  });
  return out;
}

/** Min-max normalize into [0,1]. All-equal input maps to 1. */
export function minMaxNormalize(xs: number[]): number[] {
  if (xs.length === 0) return [];
  const min = Math.min(...xs);
  const max = Math.max(...xs);
  if (max === min) return xs.map(() => 1);
  return xs.map((x) => (x - min) / (max - min));
}

export const clamp = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x));

export const pct = (x: number | null): string => (x === null ? '—' : `${Math.round(x * 100)}%`);
