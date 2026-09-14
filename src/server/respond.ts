import { NextResponse } from 'next/server';

/**
 * Uniform error shape. Messages are written for a developer using RAGLab and
 * never include the request payload, document text, or any credential — an
 * upstream provider's message is passed through only after the provider
 * adapters have stripped it to status + provider text.
 */
export function apiError(message: string, status: number, retryAfterSeconds?: number) {
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  if (retryAfterSeconds !== undefined) headers['retry-after'] = String(retryAfterSeconds);
  return NextResponse.json({ error: message }, { status, headers });
}

export function apiOk<T>(data: T, status = 200) {
  return NextResponse.json(data, { status, headers: { 'cache-control': 'no-store' } });
}
