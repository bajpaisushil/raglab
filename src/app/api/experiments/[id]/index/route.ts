import { experimentRegistry } from '@/core/experiments';
import { rateLimit, callerKey, PRESETS } from '@/server/rate-limit';
import { apiError, apiOk } from '@/server/respond';
import { engineView } from '@/server/serialize';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  const limit = rateLimit(callerKey(request, 'index'), PRESETS.upload);
  if (!limit.allowed) return apiError('Rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  const { id } = await params;
  const engine = experimentRegistry.get(id);
  if (!engine) return apiError('Experiment not found or expired.', 404);

  try {
    const result = await engine.index();
    return apiOk({ ...engineView(engine), ...result });
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Indexing failed.', 400);
  }
}
