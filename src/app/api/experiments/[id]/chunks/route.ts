import { experimentRegistry } from '@/core/experiments';
import { apiError, apiOk } from '@/server/respond';
import { chunkSummary, paginate } from '@/server/serialize';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ id: string }> };

/** Paginated chunk listing. Text is only included when explicitly requested. */
export async function GET(request: Request, { params }: Params) {
  const { id } = await params;
  const engine = experimentRegistry.get(id);
  if (!engine) return apiError('Experiment not found or expired.', 404);

  const url = new URL(request.url);
  const offset = Number(url.searchParams.get('offset') ?? '0') || 0;
  const limit = Math.min(200, Number(url.searchParams.get('limit') ?? '50') || 50);
  const includeText = url.searchParams.get('text') === '1';

  const page = paginate(engine.chunkList, offset, limit);
  return apiOk({
    ...page,
    items: page.items.map((c) => chunkSummary(c, includeText)),
    stats: engine.chunkSet?.stats ?? null,
  });
}
