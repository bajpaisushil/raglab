/**
 * Retry for transient upstream failures.
 *
 * A hosted model returning 503 "experiencing high demand, try again later" is
 * the vendor asking to be retried. Surfacing it as a dead run makes RAGLab look
 * broken for something that is neither the user's fault nor RAGLab's, and that
 * a second attempt a second later usually fixes.
 *
 * Deliberately narrow: only statuses the vendor has declared retryable, and
 * only for requests that are safe to repeat. A 4xx that means "your key is
 * wrong" or "that model does not exist" must fail immediately and loudly — a
 * retry there just delays a message the user needs to read.
 */

import { isQuotaExhaustedError } from './errors';

/** 408 timeout, 429 rate limit, and the 5xx family that means "busy, not broken". */
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

const DEFAULT_ATTEMPTS = 3;
const BASE_DELAY_MS = 600;
const MAX_DELAY_MS = 6_000;
/**
 * Per attempt. Generation legitimately takes tens of seconds on a long context,
 * so this is generous — but unbounded is not a timeout, and without one a
 * stalled vendor connection hangs the run forever.
 */
const DEFAULT_TIMEOUT_MS = 25_000;
/**
 * Ceiling across all attempts. Retrying is meant to survive a blip, not to
 * multiply a slow call: three 30-second attempts is ninety seconds of a user
 * watching a spinner, which is worse than one honest failure.
 */
const DEFAULT_BUDGET_MS = 35_000;

export interface RetryOptions {
  /** Total attempts including the first. */
  attempts?: number;
  /** Abort a single attempt after this long. */
  timeoutMs?: number;
  /** Stop starting new attempts once this much time has elapsed overall. */
  budgetMs?: number;
  signal?: AbortSignal;
  /** Called before each wait, so a caller can report "retrying in 2s…". */
  onRetry?: (info: { attempt: number; status: number; delayMs: number }) => void;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Request aborted.'));
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new Error('Request aborted.'));
      },
      { once: true },
    );
  });

/**
 * Honour `Retry-After` when the vendor sends one — it knows better than our
 * backoff curve — then fall back to exponential with jitter. Jitter matters
 * because without it every client retries on the same beat and re-creates the
 * spike that caused the 503.
 */
function delayFor(attempt: number, res: Response): number {
  const header = res.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_DELAY_MS);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.min(Math.max(0, at - Date.now()), MAX_DELAY_MS);
  }
  const backoff = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
  return Math.round(backoff * (0.5 + Math.random() * 0.5));
}

/**
 * A 429 can be either a transient per-minute spike or a permanently exhausted
 * quota/billing limit. Inspect a clone before retrying so an exhausted API key
 * fails immediately instead of stalling behind exponential backoff.
 */
async function isPermanentQuotaFailure(res: Response): Promise<boolean> {
  if (res.status === 402) return true;
  if (res.status !== 429) return false;
  try {
    const text = await res.clone().text();
    return isQuotaExhaustedError(text, res.status);
  } catch {
    return false;
  }
}

/**
 * Runs `send` until it returns a non-retryable response or attempts run out.
 * Returns the last response either way — the caller still owns error shaping,
 * so a giving-up 503 reads exactly as it does today.
 */
export async function fetchWithRetry(
  send: (signal: AbortSignal) => Promise<Response>,
  options: RetryOptions = {},
): Promise<Response> {
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const startedAt = Date.now();
  let last: Response | null = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const timer = AbortSignal.timeout(timeoutMs);
    // The caller's own cancellation still wins; the timeout only adds a ceiling.
    const signal = options.signal ? AbortSignal.any([options.signal, timer]) : timer;
    let res: Response;
    try {
      res = await send(signal);
    } catch (e) {
      if (options.signal?.aborted) throw new Error('Request cancelled.');
      if (timer.aborted) {
        throw new Error(`Upstream provider request timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }
      throw e;
    }

    if (res.ok || !RETRYABLE.has(res.status) || attempt === attempts) return res;
    if (await isPermanentQuotaFailure(res)) return res;

    last = res;
    const delayMs = delayFor(attempt, res);
    // Never start an attempt that would run past the budget: better one clear
    // failure now than a slower one the user has stopped waiting for.
    if (Date.now() - startedAt + delayMs > budgetMs) return res;
    options.onRetry?.({ attempt, status: res.status, delayMs });
    // The body is never read on a retryable response, so nothing leaks between
    // attempts and the connection can be released.
    void res.body?.cancel().catch(() => undefined);
    await sleep(delayMs, options.signal);
  }

  // Unreachable while attempts >= 1, but keeps the return type honest.
  return last ?? send(AbortSignal.timeout(timeoutMs));
}

export const isRetryableStatus = (status: number): boolean => RETRYABLE.has(status);
