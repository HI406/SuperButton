/**
 * SuperButton 管理端 Service Worker。
 * 缓存应用外壳与按钮照片，支持离线打开；配置读写始终实时走蓝牙。
 */
const CACHE_NAME = 'superbutton-shell-v8';

/** 需要预缓存的应用外壳资源 */
const APP_SHELL = [
  './',
  './index.html',
  './styles.css?v=8',
  './app.js?v=8',
  './protocol.js?v=8',
  './theme-init.js?v=8',
  './manifest.webmanifest',
  './assets/superbutton-front.webp',
  './assets/superbutton-front-360.webp',
  './assets/favicon.svg',
  './assets/icon-180.png',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-maskable-512.png'
];

/**
 * 安装阶段：预缓存应用外壳。
 */
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
      .catch((error) => console.warn('[SW] 预缓存失败', error))
  );
});

/**
 * 激活阶段：清理旧版本缓存并接管页面。
 */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

/**
 * 请求阶段：导航请求网络优先，静态资源缓存优先并后台更新。
 */
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          return response;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response && response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});

