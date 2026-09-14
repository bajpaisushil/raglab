import { NextResponse } from 'next/server';
import { z } from 'zod';
import { readServerEnv } from '@/providers/env';
import { getReranker, listRerankers } from '@/providers/rerankers';
import { rateLimit, callerKey, PRESETS } from '@/server/rate-limit';
import { apiError } from '@/server/respond';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.object({
  providerId: z.string().min(1).max(120),
  query: z.string().max(4000),
  topN: z.number().int().positive().max(100),
  candidates: z
    .array(
      z.object({
        id: z.string(),
        text: z.string().max(60_000),
        score: z.number(),
        metadata: z.record(z.unknown()),
      }),
    )
    .max(200),
});

export async function POST(request: Request) {
  const limit = rateLimit(callerKey(request, 'rerank'), PRESETS.query);
  if (!limit.allowed) return apiError('Rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return apiError('Invalid request body.', 400);

  const env = readServerEnv();
  const descriptor = listRerankers(env).find((d) => d.id === parsed.data.providerId);
  if (!descriptor) return apiError(`Unknown reranker "${parsed.data.providerId}".`, 404);
  if (!descriptor.available) {
    return apiError(descriptor.unavailableReason ?? 'Provider is not configured.', 409);
  }

  try {
    const reranker = getReranker(parsed.data.providerId, env);
    const results = await reranker.rerank(parsed.data);
    return NextResponse.json({ results });
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Reranking failed.', 502);
  }
}
