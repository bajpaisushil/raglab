import { NextResponse } from 'next/server';
import { readServerEnv } from '@/providers/env';
import { buildCatalog } from '@/providers/resolve';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Reports which providers are usable. Returns descriptors only — availability
 * booleans and human-readable reasons — and never the credential values
 * themselves, which stay in the server environment.
 */
export async function GET() {
  const catalog = buildCatalog(readServerEnv());
  return NextResponse.json(catalog, {
    headers: { 'cache-control': 'no-store' },
  });
}
