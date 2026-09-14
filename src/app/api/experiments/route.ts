import { z } from 'zod';
import { RagEngine, experimentRegistry } from '@/core/experiments';
import { readServerEnv } from '@/providers/env';
import { LIMITS } from '@/server/limits';
import { rateLimit, callerKey, PRESETS } from '@/server/rate-limit';
import { apiError, apiOk } from '@/server/respond';
import { engineView } from '@/server/serialize';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CreateBody = z.object({
  source: z.enum(['demo', 'upload']).default('upload'),
  label: z.string().max(120).optional(),
  ttlMinutes: z.number().int().min(5).max(720).optional(),
});

/** Lists the experiments held by THIS server instance. See the registry's note on ephemerality. */
export async function GET() {
  return apiOk({
    experiments: experimentRegistry.summaries(),
    ttlMinutes: LIMITS.ttlMinutes,
    note: 'Experiments are held in memory and are deleted on expiry. A serverless deployment may recycle instances sooner.',
  });
}

export async function POST(request: Request) {
  const limit = rateLimit(callerKey(request, 'experiments'), PRESETS.general);
  if (!limit.allowed) return apiError('Rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  const parsed = CreateBody.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return apiError('Invalid request body.', 400);

  const engine = RagEngine.create({
    source: parsed.data.source,
    label: parsed.data.label,
    ttlMinutes: parsed.data.ttlMinutes ?? LIMITS.ttlMinutes,
    env: readServerEnv(),
    execution: 'server',
  });
  experimentRegistry.register(engine);
  experimentRegistry.startSweeper();

  if (parsed.data.source === 'demo') {
    await engine.loadDemo();
    await engine.rechunk();
    await engine.index();
  }

  return apiOk(engineView(engine), 201);
}
