/**
 * Limits the browser needs to know about. Deliberately separate from
 * `src/server/limits.ts`, which reads `process.env` and must never be pulled
 * into the client bundle. These are conservative defaults; the server enforces
 * the authoritative values and rejects anything over them.
 */
export const LIMITS_CLIENT = {
  ttlMinutes: 60,
  maxFileBytes: 8 * 1024 * 1024,
  maxFiles: 5,
  acceptAttribute: '.pdf,.txt,.md,.markdown,.docx',
} as const;
