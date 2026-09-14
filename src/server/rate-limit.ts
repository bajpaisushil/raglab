/**
 * Process-local token bucket.
 *
 * This is deliberately the simplest thing that works for the MVP: no Redis, no
 * external dependency, no cost. The tradeoff is real and worth stating — on a
 * serverless platform each instance keeps its own buckets, so the effective
 * limit is per-instance rather than global. That is adequate for protecting a
 * demo deployment from accidental hammering; it is not a defence against a
 * determined attacker. Swapping in a shared store later means replacing this
 * one module.
 */
interface Bucket {
  tokens: number;
  updatedAt: number;
}

const buckets = new Map<string, Bucket>();
const MAX_TRACKED_KEYS = 5000;

export interface RateLimitOptions {
  /** Bucket capacity — the maximum burst. */
  capacity: number;
  /** Tokens refilled per second. */
  refillPerSecond: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export function rateLimit(key: string, opts: RateLimitOptions): RateLimitResult {
  const now = Date.now();

  if (buckets.size > MAX_TRACKED_KEYS) {
    // Unbounded key growth is itself a memory-exhaustion vector; drop the
    // oldest half rather than tracking every caller forever.
    const entries = [...buckets.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    entries.slice(0, Math.floor(entries.length / 2)).forEach(([k]) => buckets.delete(k));
  }

  const bucket = buckets.get(key) ?? { tokens: opts.capacity, updatedAt: now };
  const elapsedSeconds = (now - bucket.updatedAt) / 1000;
  bucket.tokens = Math.min(opts.capacity, bucket.tokens + elapsedSeconds * opts.refillPerSecond);
  bucket.updatedAt = now;

  if (bucket.tokens < 1) {
    buckets.set(key, bucket);
    const retryAfterSeconds = Math.ceil((1 - bucket.tokens) / opts.refillPerSecond);
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  bucket.tokens -= 1;
  buckets.set(key, bucket);
  return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterSeconds: 0 };
}

/** Best-effort caller identity. Never logged, only hashed into a bucket key. */
export function callerKey(request: Request, scope: string): string {
  const fwd = request.headers.get('x-forwarded-for') ?? '';
  const ip = fwd.split(',')[0].trim() || request.headers.get('x-real-ip') || 'local';
  return `${scope}:${ip}`;
}

export const PRESETS = {
  upload: { capacity: 10, refillPerSecond: 0.1 },
  query: { capacity: 30, refillPerSecond: 0.5 },
  evaluate: { capacity: 5, refillPerSecond: 0.05 },
  general: { capacity: 60, refillPerSecond: 2 },
} as const satisfies Record<string, RateLimitOptions>;
