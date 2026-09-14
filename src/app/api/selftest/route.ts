import { runSelfTest } from '@/core/selftest';
import { apiError, apiOk } from '@/server/respond';
import { rateLimit, callerKey, PRESETS } from '@/server/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * Runs the end-to-end pipeline verification against the bundled demo corpus.
 * Exposed as a route so `npm run dev` plus one request is enough to confirm a
 * fresh clone works, with no test runner to install.
 */
export async function GET(request: Request) {
  const limit = rateLimit(callerKey(request, 'selftest'), PRESETS.evaluate);
  if (!limit.allowed) return apiError('Rate limit exceeded. Try again shortly.', 429, limit.retryAfterSeconds);

  try {
    const report = await runSelfTest();
    return apiOk(report, report.failed === 0 ? 200 : 500);
  } catch (e) {
    return apiError(e instanceof Error ? `Self-test crashed: ${e.message}` : 'Self-test crashed.', 500);
  }
}
