import { experimentRegistry } from '@/core/experiments';
import { LIMITS, validateUpload } from '@/server/limits';
import { sanitizeFileName } from '@/core/security/sanitize';
import { rateLimit, callerKey, PRESETS } from '@/server/rate-limit';
import { apiError, apiOk } from '@/server/respond';
import { engineView } from '@/server/serialize';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Params = { params: Promise<{ id: string }> };

/**
 * Uploads are treated as untrusted input: the declared name, type and size are
 * all attacker-controlled, so each is validated before a single byte reaches a
 * parser, and the name is sanitised before it is ever echoed back.
 */
export async function POST(request: Request, { params }: Params) {
  const limit = rateLimit(callerKey(request, 'upload'), PRESETS.upload);
  if (!limit.allowed) return apiError('Upload rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  const { id } = await params;
  const engine = experimentRegistry.get(id);
  if (!engine) return apiError('Experiment not found or expired.', 404);

  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (contentLength > LIMITS.maxRequestBytes) {
    return apiError(`Request exceeds the ${Math.round(LIMITS.maxRequestBytes / (1024 * 1024))} MB limit.`, 413);
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return apiError('Expected a multipart/form-data upload.', 400);
  }

  const files = form.getAll('files').filter((f): f is File => f instanceof File);
  if (files.length === 0) return apiError('No files were uploaded.', 400);
  if (files.length + engine.experiment.documents.length > LIMITS.maxFiles) {
    return apiError(`An experiment may hold at most ${LIMITS.maxFiles} documents.`, 400);
  }

  const accepted: string[] = [];
  const rejected: { name: string; reason: string }[] = [];

  for (const file of files) {
    const name = sanitizeFileName(file.name);
    const check = validateUpload(name, file.type, file.size);
    if (!check.ok) {
      rejected.push({ name, reason: check.reason ?? 'Rejected.' });
      continue;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await engine.addDocument({ fileName: name, mimeType: file.type, bytes });
      accepted.push(name);
    } catch (e) {
      // Parser failures are reported per-file; one bad document must not fail
      // the whole upload.
      rejected.push({ name, reason: e instanceof Error ? e.message : 'Could not parse this file.' });
    }
  }

  if (accepted.length === 0) return apiError(rejected[0]?.reason ?? 'No file could be processed.', 422);

  return apiOk({ ...engineView(engine), accepted, rejected });
}
