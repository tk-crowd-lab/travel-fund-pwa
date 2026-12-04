// sw.js - App Shell キャッシュによる完全オフライン対応 Service Worker

const CACHE_NAME = 'travel-fund-pwa-v7';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './config.js',
  './manifest.webmanifest',
  './src/app.js',
  './src/db.js',
  './src/logic.js',
  './src/sync.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // GAS API等の外部リクエストはキャッシュせずそのままネットワークへ
  if (url.origin !== self.location.origin) {
    return;
  }

  // ナビゲーションやApp Shellは Cache-First（オフライン確実起動）
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) {
        return cached;
      }
      return fetch(req).then((networkRes) => {
        if (networkRes && networkRes.status === 200 && networkRes.type === 'basic') {
          const clone = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return networkRes;
      });
    }).catch(() => caches.match('./index.html'))
  );
});
