import { NextResponse } from 'next/server';
import { z } from 'zod';
import { readServerEnv } from '@/providers/env';
import { getEmbeddingProvider, listEmbeddingProviders } from '@/providers/embeddings';
import { rateLimit, callerKey, PRESETS } from '@/server/rate-limit';
import { apiError } from '@/server/respond';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.object({
  providerId: z.string().min(1).max(120),
  texts: z.array(z.string().max(40_000)).min(1).max(128),
});

/**
 * Embeds text with a provider whose API key lives on the server. Only reached
 * when the user has explicitly selected an external provider — the local
 * providers run entirely in the browser and never hit this route.
 */
export async function POST(request: Request) {
  const limit = rateLimit(callerKey(request, 'embed'), PRESETS.query);
  if (!limit.allowed) return apiError('Rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return apiError('Invalid request body.', 400);

  const env = readServerEnv();

  // Availability is a configuration question, not an upstream failure, so it is
  // answered before the provider is constructed — a missing key must not be
  // reported as a bad gateway.
  const descriptor = listEmbeddingProviders(env).find((d) => d.id === parsed.data.providerId);
  if (!descriptor) return apiError(`Unknown embedding provider "${parsed.data.providerId}".`, 404);
  if (!descriptor.available) {
    return apiError(descriptor.unavailableReason ?? 'Provider is not configured.', 409);
  }

  try {
    const provider = getEmbeddingProvider(parsed.data.providerId, env);
    const vectors = await provider.embedBatch(parsed.data.texts);
    return NextResponse.json({ vectors, dimensions: vectors[0]?.length ?? provider.dimensions });
  } catch (e) {
    // The provider's message is surfaced; the request payload never is.
    return apiError(e instanceof Error ? e.message : 'Embedding failed.', 502);
  }
}
