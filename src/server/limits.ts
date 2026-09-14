import { SUPPORTED_EXTENSIONS, SUPPORTED_MIME_TYPES } from '@/providers/parsers';

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Upload limits. Kept deliberately modest: the MVP target is Vercel's
 * serverless runtime, where request bodies and execution time are bounded.
 * RAGLab is a playground for understanding a pipeline, not a bulk ingestion
 * service — the interfaces are shaped so a dedicated worker can be added later
 * without changing the domain layer.
 */
export const LIMITS = {
  get maxFileBytes() {
    return envInt('RAGLAB_MAX_UPLOAD_MB', 8, 1, 25) * 1024 * 1024;
  },
  get maxFiles() {
    return envInt('RAGLAB_MAX_FILES', 5, 1, 20);
  },
  get maxRequestBytes() {
    return this.maxFileBytes * this.maxFiles + 1024 * 512;
  },
  get ttlMinutes() {
    return envInt('RAGLAB_EXPERIMENT_TTL_MINUTES', 60, 5, 720);
  },
  /** Ceiling on chunks per experiment, to bound memory and response size. */
  maxChunks: 20000,
  /** Ceiling on evaluation cases per run. */
  maxEvaluationCases: 50,
  maxQuestionLength: 2000,
} as const;

export const ALLOWED_EXTENSIONS = SUPPORTED_EXTENSIONS;
export const ALLOWED_MIME_TYPES = SUPPORTED_MIME_TYPES;

export interface FileValidationResult {
  ok: boolean;
  reason?: string;
}

/**
 * Validates an upload before any parsing happens. Extension and declared MIME
 * type are both attacker-controlled, so this is a cheap first gate, not a
 * guarantee — the parsers themselves must also tolerate hostile input.
 */
export function validateUpload(name: string, mimeType: string, sizeBytes: number): FileValidationResult {
  if (sizeBytes <= 0) return { ok: false, reason: 'File is empty.' };
  if (sizeBytes > LIMITS.maxFileBytes) {
    return {
      ok: false,
      reason: `File exceeds the ${Math.round(LIMITS.maxFileBytes / (1024 * 1024))} MB limit.`,
    };
  }
  const lower = name.toLowerCase();
  const extOk = ALLOWED_EXTENSIONS.some((e) => lower.endsWith(e));
  if (!extOk) {
    return { ok: false, reason: `Unsupported file type. Allowed: ${ALLOWED_EXTENSIONS.join(', ')}.` };
  }
  // An unknown/blank MIME type is tolerated (browsers are inconsistent), but a
  // MIME type that contradicts the extension is rejected.
  if (mimeType && !ALLOWED_MIME_TYPES.includes(mimeType) && mimeType !== 'application/octet-stream') {
    return { ok: false, reason: `Declared content type "${mimeType}" is not supported.` };
  }
  return { ok: true };
}
