import { version } from '$app/env';
import { assets, immutable } from '$app/manifest';
import { self as sw } from '$app/service-worker';

const CACHE_NAME = `cache-${version}`;

// Immutable files are content-hashed build output, assets are from static/.
// Manifest paths are relative to the base path, where this worker also is.
const CACHED_ASSETS = new Set(
  [...immutable, ...assets].map(({ path }) => new URL(path, sw.location.href).pathname)
);

sw.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll([...CACHED_ASSETS]))
      .then(() => sw.skipWaiting())
  );
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
      )
      .then(() => sw.clients.claim())
  );
});

sw.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Only handle same-origin requests
  if (url.origin !== sw.location.origin) return;

  // Never cache API routes (includes SSE streams)
  if (url.pathname.startsWith('/api/')) return;

  // Cache-first for known static assets
  if (CACHED_ASSETS.has(url.pathname)) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        return cached || fetch(event.request);
      })
    );
    return;
  }

  // Everything else: let the browser handle normally (network-only)
});
