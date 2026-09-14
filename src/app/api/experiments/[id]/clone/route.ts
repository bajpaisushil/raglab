import { z } from 'zod';
import { experimentRegistry } from '@/core/experiments';
import { apiError, apiOk } from '@/server/respond';
import { engineView } from '@/server/serialize';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Params = { params: Promise<{ id: string }> };

const Body = z.object({
  label: z.string().max(120).optional(),
  /**
   * Partial config overrides applied to the clone. Validated loosely here and
   * strictly by the engine's own config merge — the point of a clone is to vary
   * exactly one or two settings.
   */
  config: z.record(z.unknown()).optional(),
  /** Re-chunk and re-index immediately so the clone is ready to query. */
  build: z.boolean().default(true),
});

export async function POST(request: Request, { params }: Params) {
  const { id } = await params;
  const engine = experimentRegistry.get(id);
  if (!engine) return apiError('Experiment not found or expired.', 404);

  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return apiError('Invalid clone request.', 400);

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const clone = await engine.clone(parsed.data.config as any, parsed.data.label);
    experimentRegistry.register(clone);
    if (parsed.data.build && clone.documents.length > 0) {
      await clone.rechunk();
      await clone.index();
    }
    return apiOk(engineView(clone), 201);
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Clone failed.', 400);
  }
}
