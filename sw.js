const CACHE_NAME = 'tim-league-shell-v59';
const APP_SHELL = [
  './index.html',
  './tournaments.html',
  './rankings.html',
  './play.html',
  './cup.html',
  './community.html',
  './login.html',
  './signup.html',
  './privacy.html',
  './terms.html',
  './style.css?v=58',
  './community.css?v=1',
  './member-experience.css?v=7',
  './site-config.js',
  './script.js?v=58',
  './community.js?v=2',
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
      fetch(event.request).catch(async () => {
        const cachedPage = await caches.match(event.request, { ignoreSearch: true });
        return cachedPage || await caches.match('./index.html') || await caches.match('./login.html') || Response.error();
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
