// MicroTester Progressive Web App - Service Worker
const CACHE_NAME = 'microtester-v1.6';

const ASSETS_TO_CACHE = [
  './',
  'start.html',
  'main.html',
  'manifest.json',
  'css/common.css',
  'css/start.css',
  'css/main.css',
  'js/app.js?v=7',
  'js/multimeter.js?v=27',
  'js/oscilloscope.js?v=21',
  'js/spectrum.js?v=8',
  'js/dsp.js?v=1',
  'js/comp_tester.js?v=22',
  'js/pwm_generator.js?v=5',
  'js/signal_generator.js?v=8',
  'js/logger.js?v=2',
  'js/freqresp.js?v=71',
  'js/sdr.js?v=41',
  'js/sdr_scan.js?v=7',
  'js/modulator.js?v=7',
  'js/calibration.js?v=8',
  'js/usb_protocol.js?v=9',
  'js/dfu.js',
  'js/dfuse.js',
  'img/icon.svg',
  'img/stm32f401.svg',
  'firmware/MicroTester_STM32F401.bin'
];

// Install: Cache all offline assets & firmware binary
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      console.log('[PWA SW] Pre-caching all app assets and firmware binary...');
      return Promise.all(
        ASSETS_TO_CACHE.map((url) => {
          return cache.add(url).catch((err) => {
            console.warn(`[PWA SW] Failed to cache: ${url}`, err);
          });
        })
      );
    })
  );
  self.skipWaiting();
});

// Activate: Cleanup old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            console.log('[PWA SW] Removing legacy cache:', key);
            return caches.delete(key);
          }
        })
      );
    })
  );
  self.clients.claim();
});

// Fetch: Cache-First strategy with network fallback
self.addEventListener('fetch', (event) => {
  // Only handle GET requests
  if (event.request.method !== 'GET') return;

  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) {
        // Fetch background update for cache if online
        fetch(event.request)
          .then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              caches.open(CACHE_NAME).then((cache) => {
                cache.put(event.request, networkResponse);
              });
            }
          })
          .catch(() => { });
        return cachedResponse;
      }

      // Not in cache: fetch from network and store in cache
      return fetch(event.request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const responseClone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(event.request, responseClone);
            });
          }
          return networkResponse;
        })
        .catch(() => {
          // Offline fallback for HTML navigation
          if (event.request.mode === 'navigate') {
            return caches.match('start.html') || caches.match('main.html');
          }
        });
    })
  );
});
