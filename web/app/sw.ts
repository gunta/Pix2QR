declare const __PRECACHE_ASSETS__: string[];
declare const __CACHE_REVISION__: string;

const sw = self as unknown as ServiceWorkerGlobalScope;
const scope = sw.registration.scope;
const cachePrefix = `pix2qr:${scope}:`;
const cacheName = cachePrefix + __CACHE_REVISION__;
const assets = new Set(__PRECACHE_ASSETS__.map(path => new URL(path, scope).href));
// The scope URL is the landing page; the app lives at app.html.
const landing = new URL('index.html', scope).href;

sw.addEventListener('install', event => {
  // All cache writes happen here, from the fixed production build asset list.
  const requests = Array.from(assets, url => new Request(url, { cache: 'reload' }));
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(requests)));
});

sw.addEventListener('activate', event => {
  // Waiting for old clients to close keeps their lazy-loaded workers available.
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(cachePrefix) && key !== cacheName)
    .map(key => caches.delete(key))))
    .then(() => sw.clients.claim()));
});

sw.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Request URLs keep the fragment, where URL-mode links carry the photo.
  url.hash = '';
  if (request.mode === 'navigate') url.search = '';
  const asset = url.href === scope ? landing : url.href;
  if (!assets.has(asset)) return;

  event.respondWith(caches.open(cacheName)
    .then(cache => cache.match(asset))
    .then(cached => cached ?? fetch(request)));
});

export {};
