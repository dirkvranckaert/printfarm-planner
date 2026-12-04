const CACHE_NAME = 'printfarm-v8';
const SHELL_URLS = ['/', '/index.html', '/style.css', '/statusCount.js', '/linkActiveStatuses.js', '/reshoveMove.js', '/app.js', '/favicon.svg', '/manifest.json'];

// App shell CODE (HTML/CSS/JS): served network-first so a deploy reaches
// returning users on their next load. Previously these were cache-first with
// only background revalidation (`cached || fetchPromise`), which pinned each
// browser to whatever app.js it first cached until CACHE_NAME changed — so a
// shipped fix never reached a user until someone remembered to bump the cache.
const CODE_SHELL = new Set(['/', '/index.html', '/style.css', '/statusCount.js', '/linkActiveStatuses.js', '/reshoveMove.js', '/app.js']);

// Cache app shell on install
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting())
  );
});

// Clean old caches on activate
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Network-first for API, cache-first for static assets
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // API requests: always network
  // Only handle http(s) requests — skip extensions, data URIs, etc.
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/login' || url.pathname === '/logout') {
    return;
  }

  // App shell code: network-first. Serve the freshest HTML/CSS/JS when online
  // (updating the cache), and fall back to the cached copy only when offline.
  if (CODE_SHELL.has(url.pathname)) {
    event.respondWith(
      fetch(event.request).then(response => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => caches.match(event.request))
    );
    return;
  }

  // Other static assets (favicon, manifest, uploads, …): cache-first, fall back to network
  event.respondWith(
    caches.match(event.request).then(cached => {
      const fetchPromise = fetch(event.request).then(response => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => cached);

      return cached || fetchPromise;
    })
  );
});

// Push notifications
self.addEventListener('push', event => {
  const data = event.data?.json() ?? {};
  const options = {
    body: data.body || '',
    icon: data.icon || '/favicon.svg',
    badge: data.badge || '/favicon.svg',
    tag: data.tag || 'printfarm',
    renotify: data.renotify !== false,
    requireInteraction: !!data.requireInteraction,
    silent: !!data.silent,
    data: { url: data.url || '/' },
  };
  if (data.image) options.image = data.image;
  if (Array.isArray(data.actions)) options.actions = data.actions;

  event.waitUntil((async () => {
    await self.registration.showNotification(data.title || 'PrintFarm Planner', options);
    // Browsers won't let the SW play audio directly, but any open tab can.
    // Tell every client to play a bell so the notification is audible even
    // when the OS sound for web push is muted.
    if (data.playSound !== false) {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of clients) c.postMessage({ type: 'play-sound', kind: data.soundKind || 'bell' });
    }
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';
  event.waitUntil((async () => {
    const list = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if ('focus' in c) {
        try { await c.focus(); } catch {}
        // Tell the already-open tab to deep-link into the target view.
        // The client listens for { type: 'navigate' } and calls handleDeepLink.
        try { c.postMessage({ type: 'navigate', url: targetUrl }); } catch {}
        return;
      }
    }
    if (clients.openWindow) return clients.openWindow(targetUrl);
  })());
});
