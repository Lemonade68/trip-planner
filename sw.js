/* 离线支持：应用外壳与行程数据「网络优先、断网回退缓存」；地图瓦片「缓存优先」（只缓存你浏览过的区域）。 */
const VERSION = 'trip-planner-v11';
const SHELL_CACHE = `${VERSION}-shell`;
const TILE_CACHE = `${VERSION}-tiles`;
const MAX_TILES = 1500;
const SHELL_FILES = [
  './',
  './index.html',
  './manifest.json',
  './css/app.css',
  './js/app.js',
  './js/map.js',
  './js/merge.js',
  './js/routing.js',
  './js/search.js',
  './js/store.js',
  './js/sync.js',
  './js/ui.js',
];
const TILE_HOST_RE = /(^|\.)tile\.openstreetmap\.(org|fr)$|^server\.arcgisonline\.com$/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((c) =>
        Promise.all(
          SHELL_FILES.map((u) =>
            fetch(u, { cache: 'no-cache' }).then((r) => (r && r.ok ? c.put(u, r) : null))
          )
        )
      )
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

async function trimTiles(cache) {
  const keys = await cache.keys();
  if (keys.length > MAX_TILES) {
    await Promise.all(keys.slice(0, keys.length - MAX_TILES + 200).map((k) => cache.delete(k)));
  }
}

async function networkFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  try {
    const netPromise = fetch(request.url, { cache: 'no-cache' });
    // 信号很差时（有缓存可用），5 秒内没响应就先用缓存
    const res = cached
      ? await Promise.race([
          netPromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000)),
        ])
      : await netPromise;
    if (res && res.ok) cache.put(request, res.clone());
    return res;
  } catch (err) {
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const shell = await cache.match('./index.html');
      if (shell) return shell;
    }
    throw err;
  }
}

async function cacheFirstTile(request) {
  const cache = await caches.open(TILE_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res && (res.ok || res.type === 'opaque')) {
    cache.put(request, res.clone()).then(() => trimTiles(cache));
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    if (url.pathname.indexOf('/api/') !== -1) return;
    event.respondWith(networkFirst(req));
    return;
  }
  if (TILE_HOST_RE.test(url.hostname)) {
    event.respondWith(cacheFirstTile(req));
  }
});

