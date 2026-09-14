import { z } from 'zod';
import { readServerEnv } from '@/providers/env';
import { getVectorStore } from '@/providers/vectorstores';
import { rateLimit, callerKey, PRESETS } from '@/server/rate-limit';
import { apiError, apiOk } from '@/server/respond';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Namespaces are the experiment isolation boundary, so the shape is enforced
 * here rather than trusted: a caller must not be able to address another
 * experiment's vectors, or escape into a provider-level wildcard.
 */
const Namespace = z
  .string()
  .min(3)
  .max(64)
  .regex(/^exp_[A-Za-z0-9]+$/, 'Namespace must be an experiment id.');

const VectorRecord = z.object({
  id: z.string().min(1).max(200),
  values: z.array(z.number()).min(1).max(4096),
  metadata: z.record(z.unknown()),
  text: z.string().max(60_000).optional(),
});

const FilterClause = z.object({
  id: z.string(),
  field: z.string().max(120),
  op: z.string().max(20),
  value: z.unknown().optional(),
  enabled: z.boolean(),
});

const Body = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('upsert'),
    providerId: z.string().min(1).max(120),
    namespace: Namespace,
    vectors: z.array(VectorRecord).max(200),
  }),
  z.object({
    op: z.literal('search'),
    providerId: z.string().min(1).max(120),
    namespace: Namespace,
    query: z.object({
      vector: z.array(z.number()).max(4096).optional(),
      text: z.string().max(4000).optional(),
      topK: z.number().int().positive().max(200),
      minScore: z.number().optional(),
      includeValues: z.boolean().optional(),
      filter: z
        .object({ combinator: z.enum(['and', 'or']), clauses: z.array(FilterClause).max(30) })
        .optional(),
    }),
  }),
  z.object({
    op: z.literal('deleteNamespace'),
    providerId: z.string().min(1).max(120),
    namespace: Namespace,
  }),
  z.object({
    op: z.literal('stats'),
    providerId: z.string().min(1).max(120),
    namespace: Namespace,
  }),
]);

export async function POST(request: Request) {
  const limit = rateLimit(callerKey(request, 'vectorstore'), PRESETS.general);
  if (!limit.allowed) return apiError('Rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return apiError('Invalid request body.', 400);

  const body = parsed.data;
  try {
    const store = getVectorStore(body.providerId, readServerEnv());
    switch (body.op) {
      case 'upsert':
        await store.upsert(body.namespace, body.vectors);
        return apiOk({ upserted: body.vectors.length });
      case 'search': {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const results = await store.search(body.namespace, body.query as any);
        return apiOk({ results });
      }
      case 'deleteNamespace':
        await store.deleteNamespace(body.namespace);
        return apiOk({ deleted: true });
      case 'stats': {
        const stats = store.stats ? await store.stats(body.namespace) : { count: 0, dimensions: null };
        return apiOk(stats);
      }
      default:
        return apiError('Unsupported operation.', 400);
    }
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Vector store operation failed.', 502);
  }
}
