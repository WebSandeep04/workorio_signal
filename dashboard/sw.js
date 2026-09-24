// Workorio Signal — minimal service worker.
//
// Deliberately does NOT cache the app shell (index.html/login.html) or
// any /api/ data. This is a live, business-data dashboard — serving a
// stale or cross-session cached page or task list would be actively
// wrong, not just slightly outdated, so this stays intentionally narrow:
//   1. Satisfies the browser's installability requirement (a fetch
//      handler needs to exist for "Add to Home Screen" on some browsers).
//   2. Caches only the truly static, non-sensitive icon files, since
//      those never change based on who's logged in or what data exists.
// Everything else — the app shell and every /api/ call — always goes
// straight to the network, untouched.

const CACHE_NAME = "workorio-signal-static-v1";
const STATIC_ASSETS = ["/icon-192.png", "/icon-512.png", "/icon-512-maskable.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((names) => Promise.all(names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n))))
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  // Only ever serve from cache for the specific static icon files above
  // — everything else (app shell, all /api/ calls) always goes to the
  // network fresh. No event.respondWith() for anything else means the
  // browser's normal network fetch behavior applies, completely untouched.
  if (STATIC_ASSETS.includes(url.pathname)) {
    event.respondWith(caches.match(event.request).then((cached) => cached || fetch(event.request)));
  }
});
