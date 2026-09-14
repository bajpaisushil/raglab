import { z } from 'zod';
import { experimentRegistry } from '@/core/experiments';
import { LIMITS } from '@/server/limits';
import { rateLimit, callerKey, PRESETS } from '@/server/rate-limit';
import { apiError, apiOk } from '@/server/respond';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Params = { params: Promise<{ id: string }> };

const Retrieval = z
  .object({
    mode: z.enum(['vector', 'keyword', 'hybrid']).optional(),
    topK: z.number().int().min(1).max(100).optional(),
    similarityThreshold: z.number().min(0).max(1).optional(),
    metadataFilterEnabled: z.boolean().optional(),
    rerankEnabled: z.boolean().optional(),
    rerankTopN: z.number().int().min(1).max(50).optional(),
    hybridAlpha: z.number().min(0).max(1).optional(),
    fusion: z.enum(['rrf', 'weighted']).optional(),
    maxContextChunks: z.number().int().min(1).max(50).optional(),
    maxContextTokens: z.number().int().min(50).max(100_000).optional(),
    dedupeNearDuplicates: z.boolean().optional(),
    filter: z
      .object({
        combinator: z.enum(['and', 'or']),
        clauses: z
          .array(
            z.object({
              id: z.string(),
              field: z.string().max(120),
              op: z.enum([
                'eq', 'ne', 'in', 'nin', 'contains', 'startsWith',
                'exists', 'notExists', 'gt', 'gte', 'lt', 'lte',
              ]),
              value: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]).optional(),
              enabled: z.boolean(),
            }),
          )
          .max(30),
      })
      .optional(),
  })
  .optional();

const Body = z.object({
  query: z.string().min(1).max(LIMITS.maxQuestionLength),
  retrieval: Retrieval,
  /** When true the LLM is invoked and an answer is returned alongside retrieval. */
  answer: z.boolean().optional(),
});

export async function POST(request: Request, { params }: Params) {
  const limit = rateLimit(callerKey(request, 'query'), PRESETS.query);
  if (!limit.allowed) return apiError('Rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  const { id } = await params;
  const engine = experimentRegistry.get(id);
  if (!engine) return apiError('Experiment not found or expired.', 404);

  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return apiError('Invalid query request.', 400);

  try {
    if (parsed.data.retrieval) await engine.updateConfig({ retrieval: parsed.data.retrieval });
    if (parsed.data.answer) {
      const run = await engine.answer(parsed.data.query);
      return apiOk(run);
    }
    const run = await engine.retrieve(parsed.data.query);
    return apiOk(run);
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Retrieval failed.', 400);
  }
}
