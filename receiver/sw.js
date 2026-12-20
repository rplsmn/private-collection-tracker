importScripts('../shared/pct.js', '../shared/pct-relay.js');

const CACHE_LIVE = PCT.CACHE_LIVE;
const APP_BASE = new URL('app/', self.registration.scope).href;
const APP_PATH = new URL(APP_BASE).pathname;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(APP_PATH)) return;
  event.respondWith(serveApp(event.request));
  if (event.request.mode === 'navigate') {
    event.waitUntil(
      PCTRelay.checkForUpdate({
        caches,
        scope: self.registration.scope,
        fetchFn: (...args) => fetch(...args)
      }).catch(() => {})
    );
  }
});

async function serveApp(request) {
  const url = new URL(request.url);
  let rel = url.pathname.slice(APP_PATH.length);
  if (!rel || rel.endsWith('/')) rel += 'index.html';
  if (rel.startsWith('__')) {
    return new Response('Not found', { status: 404 });
  }
  const cache = await caches.open(CACHE_LIVE);
  const hit = await cache.match(APP_BASE + rel, { ignoreSearch: true });
  if (hit) return hit;
  if (request.mode === 'navigate') {
    const index = await cache.match(APP_BASE + 'index.html');
    if (index) return index;
  }
  return new Response('Absent du cache hors-ligne : recevez à nouveau l\'application.', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}
