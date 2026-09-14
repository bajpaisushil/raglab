const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford-ish, no I/L/O/U

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  const c = typeof globalThis !== 'undefined' ? (globalThis.crypto as Crypto | undefined) : undefined;
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < n; i += 1) out[i] = Math.floor(Math.random() * 256);
  return out;
}

export function randomId(length = 5): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

/** `exp_8F21A` — short enough to read aloud, long enough not to collide in a session. */
export const experimentId = (): string => `exp_${randomId(5)}`;

export const documentId = (): string => `doc_${randomId(6)}`;
export const runId = (prefix: string): string => `${prefix}_${randomId(8)}`;

/** Deterministic id for derived objects, so re-chunking yields stable ids. */
export function derivedId(prefix: string, ...parts: (string | number)[]): string {
  return `${prefix}_${parts.join('-')}`;
}

let counter = 0;
/** Monotonic within a process; used for block ids where order is the identity. */
export function seqId(prefix: string): string {
  counter += 1;
  return `${prefix}_${counter.toString(36)}`;
}
