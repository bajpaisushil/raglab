import { excerpt } from '@/core/util/text';

/**
 * Input sanitisation for anything that crosses a trust boundary: file names
 * that arrive from a browser upload, and credentials or payloads that might
 * otherwise reach a log line.
 *
 * Isomorphic on purpose — the same helpers run in the browser (where uploads
 * are handled locally) and in a route handler.
 */

const FALLBACK_NAME = 'document';
const MAX_FILE_NAME = 200;
const MAX_LOGGED_STRING = 200;
const MAX_LOG_DEPTH = 6;
const MAX_LOGGED_ARRAY = 100;

/** Trailing `.pdf`-style suffix. Bounded so `file.verylongnotanextension` is left alone. */
const EXTENSION_RE = /\.([A-Za-z0-9]{1,8})$/;

/** Windows refuses to create these regardless of the extension. */
const RESERVED_STEMS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** C0 controls plus DEL. Written as escapes so the source stays printable. */
const CONTROL_CHARS = new RegExp('[\\u0000-\\u001F\\u007F]', 'g');

/**
 * Bidirectional-override and zero-width characters. They are invisible, so a
 * name containing one displays as something other than what it is — the classic
 * `invoice‮gnp.exe` trick, which renders as `invoiceexe.png`. A file name
 * is shown to a user as a label, so it must say what it is.
 */
const DECEPTIVE_CHARS = new RegExp('[\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF\\u00AD]', 'g');

/**
 * Makes an uploaded file name safe to echo back, to use as a display label and
 * (should a deployment ever persist uploads) to use as a single path segment.
 *
 * RAGLab never writes uploads to disk, but the name travels into metadata,
 * prompts and API responses, so traversal sequences, control characters and
 * unbounded length are all removed at the boundary rather than downstream.
 */
export function sanitizeFileName(name: string): string {
  const raw = typeof name === 'string' ? name : '';

  // Keep only the last path segment: `../../etc/passwd` must be able to
  // address nothing but itself.
  const segments = raw.split(/[\\/]+/).filter((segment) => segment.trim().length > 0);
  const base = segments.length > 0 ? segments[segments.length - 1] : '';

  const cleaned = base
    .replace(CONTROL_CHARS, '')
    .replace(DECEPTIVE_CHARS, '')
    .replace(/[<>:"|?*]/g, '-') // reserved on Windows, ambiguous everywhere else
    .replace(/\s+/g, ' ')
    // Leading dots produce hidden files and are what is left of `..` segments.
    .replace(/^[.\s]+/, '')
    .trim();

  if (cleaned.length === 0) return FALLBACK_NAME;

  const match = EXTENSION_RE.exec(cleaned);
  const extension = match ? `.${match[1].toLowerCase()}` : '';
  let stem = (extension ? cleaned.slice(0, cleaned.length - extension.length) : cleaned)
    .replace(/[.\s]+$/, '')
    .trim();

  if (stem.length === 0) return FALLBACK_NAME;
  if (RESERVED_STEMS.test(stem)) stem = `_${stem}`;

  // Cap the whole name rather than just the stem, so the extension survives.
  if (stem.length + extension.length > MAX_FILE_NAME) {
    stem = stem.slice(0, MAX_FILE_NAME - extension.length).trimEnd();
  }
  if (stem.length === 0) return FALLBACK_NAME;

  return `${stem}${extension}`;
}

const MASK_PREFIX = 6;
const MASK_SUFFIX = 4;
/** Below this length no window is safe: nothing at all is revealed. */
const MASK_MIN_LENGTH = 13;

/**
 * Renders a credential safe to display or log: `sk-pro…9f2a`.
 *
 * The leading characters are enough to tell *which* key is configured (the
 * vendor prefix), the trailing ones are enough to match it against a provider
 * dashboard, and the middle — the part that makes it a secret — never appears.
 *
 * The window shrinks with the value so that a short string can never have more
 * of it revealed than hidden: a real API key is 30+ characters and gets the
 * full 6 + 4, a 16-character value gets 3 + 3, and anything under 13 characters
 * is masked entirely.
 */
export function maskSecret(value: string): string {
  const raw = typeof value === 'string' ? value : '';
  if (raw.length === 0) return '';
  if (raw.length < MASK_MIN_LENGTH) return '*'.repeat(raw.length);

  // At most a fifth of the value at each end, so the majority stays hidden.
  const window = Math.floor(raw.length / 5);
  const prefix = Math.min(MASK_PREFIX, window);
  const suffix = Math.min(MASK_SUFFIX, window);

  return `${raw.slice(0, prefix)}…${raw.slice(raw.length - suffix)}`;
}

/**
 * Credential shapes that are recognisable on sight, for text that was written
 * by someone else. Deliberately narrow: over-matching would redact parts of a
 * diagnostic message that the user needs in order to fix their configuration.
 */
const SECRET_SHAPED = /(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|pcsk_[A-Za-z0-9_-]{12,})/g;

/**
 * Removes credentials from text that is about to be shown to a user — in
 * practice, a provider's own error message on its way into an `Error` that a
 * route handler will return to the browser.
 *
 * Upstream APIs do echo key material back on an authentication failure, so the
 * values RAGLab holds are substituted explicitly and anything else that is
 * shaped like a key is masked on sight.
 */
export function redactSecretsInText(text: string, ...known: (string | undefined | null)[]): string {
  let out = typeof text === 'string' ? text : '';
  for (const secret of known) {
    // Short values would match too much of an ordinary sentence.
    if (typeof secret !== 'string' || secret.length < 8) continue;
    if (out.includes(secret)) out = out.split(secret).join(maskSecret(secret));
  }
  return out.replace(SECRET_SHAPED, (match) => maskSecret(match));
}

/**
 * True when a property name suggests its value is a credential.
 *
 * The name is normalised with separators removed, so `api_key`, `apiKey` and
 * `API-KEY` all match, while ordinary words that merely end in "key"
 * (`monkey`, `turkey`) do not.
 */
function isSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized === 'key' || normalized === 'auth' || normalized === 'pwd') return true;
  if (/(?:api|secret|private|access|signing|encryption|client)key$/.test(normalized)) return true;
  return /(secret|password|passwd|token|credential|authorization|bearer|cookie|session|signature|apikey)/.test(
    normalized,
  );
}

function truncateString(value: string): string {
  return value.length > MAX_LOGGED_STRING ? excerpt(value, MAX_LOGGED_STRING) : value;
}

/**
 * Deep-copies a value into something safe to log: credentials are masked by
 * property name, long strings collapse to a short excerpt, and binary payloads
 * are replaced by their size.
 *
 * The truncation rule is what keeps raw document text out of logs — a chunk, a
 * prompt or a parsed document body collapses to a 200-character excerpt
 * wherever it appears in the object graph.
 */
export function redactForLog(value: unknown): unknown {
  return redact(value, 0, new Set<object>());
}

/**
 * `ancestors` holds only the objects on the current path, not everything ever
 * visited. A value that appears twice in a graph — one config object referenced
 * from two fields — is a repeat, not a cycle, and must be rendered both times.
 */
function redact(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (typeof value === 'string') return truncateString(value);
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'function') return '[function]';
  if (typeof value === 'symbol') return value.toString();
  if (value === null || typeof value !== 'object') return value;

  if (ancestors.has(value)) return '[circular]';
  if (depth >= MAX_LOG_DEPTH) return '[depth limit]';

  if (value instanceof Date) return value.toISOString();
  if (value instanceof RegExp) return value.toString();
  if (value instanceof Error) return { name: value.name, message: truncateString(value.message) };

  // Binary payloads are document bytes; never expand them.
  if (ArrayBuffer.isView(value)) return `[${value.constructor?.name ?? 'TypedArray'} ${value.byteLength} bytes]`;
  if (value instanceof ArrayBuffer) return `[ArrayBuffer ${value.byteLength} bytes]`;

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const head: unknown[] = value.slice(0, MAX_LOGGED_ARRAY).map((item) => redact(item, depth + 1, ancestors));
      if (value.length > MAX_LOGGED_ARRAY) head.push(`... ${value.length - MAX_LOGGED_ARRAY} more items`);
      return head;
    }

    if (value instanceof Set) {
      const items = [...value].slice(0, MAX_LOGGED_ARRAY).map((item) => redact(item, depth + 1, ancestors));
      if (value.size > MAX_LOGGED_ARRAY) items.push(`... ${value.size - MAX_LOGGED_ARRAY} more items`);
      return items;
    }

    if (value instanceof Map) {
      const fromMap: Record<string, unknown> = {};
      value.forEach((entry, key) => {
        const name = typeof key === 'string' ? key : String(key);
        fromMap[name] = isSecretKey(name) ? maskValue(entry) : redact(entry, depth + 1, ancestors);
      });
      return fromMap;
    }

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSecretKey(key) ? maskValue(entry) : redact(entry, depth + 1, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/** Masked strings keep their prefix so the credential stays identifiable; anything else is dropped whole. */
function maskValue(value: unknown): unknown {
  if (typeof value === 'string') return maskSecret(value);
  if (value === null || value === undefined) return value;
  return '[redacted]';
}
