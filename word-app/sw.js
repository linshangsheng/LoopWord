/* 拾词 Service Worker —— 离线缓存应用外壳（v11）
   策略：
   - 同源应用外壳：网络优先 + 缓存兜底
   - 静态 CDN（如 jsdelivr xlsx）：缓存优先 + 后台更新（独立缓存桶）
   - 第三方查词/翻译 API：仅走网络，不污染离线缓存 */
const CACHE_VERSION = 'shici-v11';
const CDN_CACHE = 'shici-cdn-v11';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icon.svg',
  './css/style.css?v=11',
  './js/app.js?v=11',
  './js/db.js',
  './js/srs.js',
  './js/parse.js',
  './js/dict.js',
  './js/tts.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const keep = new Set([CACHE_VERSION, CDN_CACHE]);
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // 跨域请求：仅缓存静态 CDN 资源，不缓存词典/翻译 API
  if (url.origin !== self.location.origin) {
    if (url.hostname === 'cdn.jsdelivr.net') {
      event.respondWith(
        caches.open(CDN_CACHE).then(async (cache) => {
          const cached = await cache.match(req);
          const fetchPromise = fetch(req).then((res) => {
            if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
            return res;
          }).catch(() => cached);
          return cached || fetchPromise;
        })
      );
    }
    return;
  }

  // 同源资源：网络优先，失败回退缓存
  event.respondWith(
    caches.open(CACHE_VERSION).then(async (cache) => {
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      } catch (e) {
        const cached = await cache.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate') {
          const index = await cache.match('./index.html');
          if (index) return index;
        }
        throw e;
      }
    })
  );
});
