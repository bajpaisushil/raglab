import { NextResponse } from 'next/server';
import { z } from 'zod';
import { readServerEnv } from '@/providers/env';
import { getLLMProvider, listLLMProviders } from '@/providers/llms';
import { applyCallerKey } from '@/server/caller-key';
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
  /**
   * Bring-your-own key. Never logged, never stored, never echoed back —
   * it lives only for the duration of this request.
   */
  apiKey: z.string().min(1).max(500).optional(),
});

export async function POST(request: Request) {
  const limit = rateLimit(callerKey(request, 'generate'), PRESETS.query);
  if (!limit.allowed) return apiError('Rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return apiError('Invalid request body.', 400);

  // A caller-supplied key overrides the server's for this request only. Under
  // RAGLAB_FORCE_LOCAL the server env is already stripped and stays that way:
  // a deployment that refuses external calls cannot be talked into one.
  const serverEnv = readServerEnv();
  const env = applyCallerKey(serverEnv, parsed.data.providerId, parsed.data.apiKey);

  // A missing API key is a 409, not a 502: nothing upstream was ever contacted.
  const descriptor = listLLMProviders(env).find((d) => d.id === parsed.data.providerId);
  if (!descriptor) return apiError(`Unknown answer provider "${parsed.data.providerId}".`, 404);
  if (!descriptor.available) {
    return apiError(descriptor.unavailableReason ?? 'Provider is not configured.', 409);
  }

  try {
    const provider = getLLMProvider(parsed.data.providerId, env);
    // `apiKey` is deliberately not spread into the provider input: nothing
    // downstream needs it, and it must not reach a trace or a log.
    const { apiKey: _ignored, ...generateInput } = parsed.data;
    const output = await provider.generate({ ...generateInput, signal: request.signal });
    return NextResponse.json(output);
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Generation failed.';
    const status = /\bHTTP\s*429\b|quota|credit\s+balance|rate\s*limit/i.test(message)
      ? 429
      : /\bHTTP\s*401\b|invalid\s+api\s*key|unauthorized/i.test(message)
        ? 401
        : /\bHTTP\s*403\b/i.test(message)
          ? 403
          : /\btimed?\s*out\b/i.test(message)
            ? 504
            : 502;
    return apiError(message, status);
  }
}
