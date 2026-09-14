import { z } from 'zod';
import { experimentRegistry } from '@/core/experiments';
import { LIMITS } from '@/server/limits';
import { rateLimit, callerKey, PRESETS } from '@/server/rate-limit';
import { apiError, apiOk } from '@/server/respond';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

type Params = { params: Promise<{ id: string }> };

const Body = z.object({
  cases: z
    .array(
      z.object({
        id: z.string().max(80),
        question: z.string().min(1).max(LIMITS.maxQuestionLength),
        expectedAnswer: z.string().max(8000).optional(),
        expectedSources: z.array(z.string().max(300)).max(20).optional(),
        tags: z.array(z.string().max(40)).max(10).optional(),
      }),
    )
    .max(LIMITS.maxEvaluationCases)
    .optional(),
});

export async function POST(request: Request, { params }: Params) {
  const limit = rateLimit(callerKey(request, 'evaluate'), PRESETS.evaluate);
  if (!limit.allowed) return apiError('Rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  const { id } = await params;
  const engine = experimentRegistry.get(id);
  if (!engine) return apiError('Experiment not found or expired.', 404);

  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return apiError('Invalid evaluation request.', 400);

  try {
    const run = await engine.evaluate(parsed.data.cases);
    return apiOk(run);
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Evaluation failed.', 400);
  }
}
