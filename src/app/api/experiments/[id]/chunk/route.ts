import { z } from 'zod';
import { experimentRegistry } from '@/core/experiments';
import { apiError, apiOk } from '@/server/respond';
import { engineView } from '@/server/serialize';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ id: string }> };

const Body = z.object({
  strategy: z.enum(['fixed', 'recursive', 'sentence', 'structure']).optional(),
  chunkSize: z.number().int().min(1).max(100_000).optional(),
  chunkOverlap: z.number().int().min(0).max(50_000).optional(),
  minChunkSize: z.number().int().min(0).max(100_000).optional(),
  maxChunkSize: z.number().int().min(1).max(200_000).optional(),
  unit: z.enum(['characters', 'tokens']).optional(),
  separators: z.array(z.string().max(20)).max(20).optional(),
  sentencesPerChunk: z.number().int().min(0).max(200).optional(),
  respectSectionBoundaries: z.boolean().optional(),
  keepHeadingWithBody: z.boolean().optional(),
  stripWhitespace: z.boolean().optional(),
});

export async function POST(request: Request, { params }: Params) {
  const { id } = await params;
  const engine = experimentRegistry.get(id);
  if (!engine) return apiError('Experiment not found or expired.', 404);

  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return apiError('Invalid chunking configuration.', 400);

  try {
    await engine.updateConfig({ chunking: parsed.data });
    const set = await engine.rechunk();
    return apiOk({
      ...engineView(engine),
      stats: set.stats,
      diagnostics: set.diagnostics,
      durationMs: set.durationMs,
    });
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Chunking failed.', 400);
  }
}
