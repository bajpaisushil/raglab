/*
 * RAGLab service worker.
 *
 * Purpose: let an installed RAGLab start and run with the network off, which is
 * how the privacy claim becomes testable rather than merely stated.
 *
 * Strategy is deliberately NETWORK-FIRST for everything it handles, with the
 * cache as a fallback. Cache-first would be faster and is the usual default —
 * and it is wrong here. Next.js fingerprints its chunks per build, so a
 * cache-first worker will happily serve a chunk from an older build against a
 * newer HTML shell, producing exactly the "Loading chunk ... failed" breakage
 * that is so confusing to diagnose. Being a little slower on a warm network is
 * a good trade for never serving a self-inconsistent app.
 *
 * What is deliberately NOT touched:
 *   - /api/*        — provider availability and vendor calls must never be
 *                     answered from a stale cache, and a cached POST response
 *                     could show an answer that was never generated.
 *   - model weights — transformers.js keeps its own Cache Storage entry
 *                     ('transformers-cache'); duplicating hundreds of megabytes
 *                     here would double the disk cost for no benefit.
 */

const VERSION = 'raglab-v1';
const SHELL = `${VERSION}-shell`;

/** Routes worth having available on a cold, offline start. */
const PRECACHE_ROUTES = [
  '/',
  '/chunks',
  '/vectors',
  '/retrieval',
  '/document',
  '/evaluation',
  '/comparison',
  '/trace',
  '/experiments',
  '/icon.svg',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      // Individually, so one 404 cannot fail the whole installation.
      await Promise.allSettled(PRECACHE_ROUTES.map((url) => cache.add(url)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      // Drop every cache from a previous version, so an upgrade cannot leave
      // half of one build's assets sitting beside half of another's.
      await Promise.all(keys.filter((k) => k !== SHELL && k.startsWith('raglab-')).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

function isCacheable(request, url) {
  if (request.method !== 'GET') return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith('/api/')) return false;
  // Dev-server hot-update requests are per-build and meaningless once stale.
  if (url.pathname.includes('/_next/static/webpack/')) return false;
  return true;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (!isCacheable(request, url)) return;

  event.respondWith(
    (async () => {
      try {
        const fresh = await fetch(request);
        // Only successful, non-opaque responses are worth keeping.
        if (fresh && fresh.ok && fresh.type === 'basic') {
          const cache = await caches.open(SHELL);
          cache.put(request, fresh.clone()).catch(() => undefined);
        }
        return fresh;
      } catch {
        const cached = await caches.match(request);
        if (cached) return cached;
        // An offline navigation to a page never visited still gets the shell.
        if (request.mode === 'navigate') {
          const shell = await caches.match('/');
          if (shell) return shell;
        }
        throw new Error('Offline and no cached copy of this request.');
      }
    })(),
  );
});
