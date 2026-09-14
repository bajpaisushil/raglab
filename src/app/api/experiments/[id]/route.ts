import { experimentRegistry } from '@/core/experiments';
import { apiError, apiOk } from '@/server/respond';
import { engineView } from '@/server/serialize';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  const { id } = await params;
  const engine = experimentRegistry.get(id);
  if (!engine) return apiError('Experiment not found or expired.', 404);
  return apiOk({ ...engineView(engine), trace: engine.trace });
}

/** The "Delete Experiment Now" path. Identical to what TTL expiry runs. */
export async function DELETE(_request: Request, { params }: Params) {
  const { id } = await params;
  if (!experimentRegistry.has(id)) return apiError('Experiment not found or already deleted.', 404);
  await experimentRegistry.remove(id);
  return apiOk({ deleted: true, id });
}
