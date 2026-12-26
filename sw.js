const CACHE_NAME = 'tim-league-shell-v64';
const APP_SHELL = [
  './offline.html',
  './match-access.html',
  './match-access.js?v=1',
  './login.html',
  './signup.html',
  './privacy.html',
  './terms.html',
  './style.css?v=64',
  './cinematic.css?v=1',
  './community.css?v=4',
  './member-experience.css?v=8',
  './site-config.js',
  './script.js?v=64',
  './cinematic.js?v=1',
  './community.js?v=5',
  './kicki.svg',
  './favicon.png',
  './manifest.webmanifest'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/data/')) {
    event.respondWith(fetch(event.request));
    return;
  }

  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          const responseUrl = new URL(response.url);
          if (response.ok && !response.redirected && responseUrl.origin === url.origin && responseUrl.pathname === url.pathname) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(async () => {
          const cachedPage = await caches.match(event.request, { ignoreSearch: true });
          return cachedPage || await caches.match('./offline.html') || Response.error();
        })
    );
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok && url.origin === self.location.origin && event.request.mode !== 'navigate') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
