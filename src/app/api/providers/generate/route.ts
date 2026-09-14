import { NextResponse } from 'next/server';
import { z } from 'zod';
import { readServerEnv } from '@/providers/env';
import { getLLMProvider, listLLMProviders } from '@/providers/llms';
import { rateLimit, callerKey, PRESETS } from '@/server/rate-limit';
import { apiError } from '@/server/respond';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ContextBlock = z.object({
  chunkId: z.string(),
  header: z.array(z.string()),
  text: z.string().max(60_000),
  estimatedTokens: z.number(),
  rank: z.number(),
  citationLabel: z.string(),
});

const Body = z.object({
  providerId: z.string().min(1).max(120),
  system: z.string().max(20_000),
  prompt: z.string().max(200_000),
  context: z.array(ContextBlock).max(50),
  question: z.string().max(4000),
  maxTokens: z.number().int().positive().max(4096).optional(),
  temperature: z.number().min(0).max(2).optional(),
});

export async function POST(request: Request) {
  const limit = rateLimit(callerKey(request, 'generate'), PRESETS.query);
  if (!limit.allowed) return apiError('Rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return apiError('Invalid request body.', 400);

  const env = readServerEnv();

  // A missing API key is a 409, not a 502: nothing upstream was ever contacted.
  const descriptor = listLLMProviders(env).find((d) => d.id === parsed.data.providerId);
  if (!descriptor) return apiError(`Unknown answer provider "${parsed.data.providerId}".`, 404);
  if (!descriptor.available) {
    return apiError(descriptor.unavailableReason ?? 'Provider is not configured.', 409);
  }

  try {
    const provider = getLLMProvider(parsed.data.providerId, env);
    const output = await provider.generate(parsed.data);
    return NextResponse.json(output);
  } catch (e) {
    return apiError(e instanceof Error ? e.message : 'Generation failed.', 502);
  }
}
