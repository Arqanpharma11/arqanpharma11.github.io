/* eslint-disable no-restricted-globals */
/**
 * Offline shell.
 *
 * The app is a set of static files, so "installed and works with no network"
 * is a cache problem. Big immutable assets (the OCR core, the language data,
 * the fonts, the icons) are served cache-first; the app's own code is served
 * network-first so a new deploy is never shadowed by an old copy in the cache,
 * and falls back to the cache when the network is gone.
 *
 * The Gemini call is cross-origin and is never touched or cached here: when the
 * pharmacist is offline the cloud reader fails fast and the local reader runs.
 */

const VERSION = 'pr-v1.0.0';
const CACHE = `pharma-reader-${VERSION}`;
const SHELL = './index.html';

const PRECACHE = [
  './',
  'index.html',
  'app.js',
  'license.js',
  'store.js',
  'watch.js',
  'decide.js',
  'pdfpages.js',
  'scanner.js',
  'save.js',
  'mapping.js',
  'invoices.js',
  'theme.css',
  'manifest.webmanifest',
  'engine/index.js',
  'engine/bidi.js',
  'engine/lexicon.js',
  'engine/normalize.js',
  'engine/catalog/index.js',
  'engine/extract/fields.js',
  'engine/extract/geometry.js',
  'engine/extract/header.js',
  'engine/extract/pipeline.js',
  'engine/extract/roles.js',
  'engine/harness/score.js',
  'engine/ocr/gemini.js',
  'engine/preprocess/core.js',
  'data/catalog.json',
  'assets/Almarai-Regular.ttf',
  'vendor/tesseract.min.js',
  'vendor/worker.min.js',
  'vendor/tesseract-core-simd-lstm.wasm.js',
  'vendor/tesseract-core-simd-lstm.wasm',
  'vendor/tessdata/ara.traineddata',
  'vendor/tessdata/eng.traineddata',
  'vendor/pdf.min.js',
  'vendor/pdf.worker.min.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

const NETWORK_FIRST = /(?:\.(?:js|css|json|webmanifest|html)|^\/?$)$/i;
const CACHE_FIRST = /\.(?:wasm|traineddata|ttf|woff2?|png|jpg|jpeg|svg|ico)$/i;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // one missing file must not sink the whole install
    await Promise.allSettled(PRECACHE.map((url) => cache.add(new Request(url, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const fresh = await fetch(request);
    if (fresh && fresh.ok) cache.put(request, fresh.clone());
    return fresh;
  } catch (err) {
    const hit = await cache.match(request, { ignoreSearch: true });
    if (hit) return hit;
    if (request.mode === 'navigate') {
      const shell = await cache.match(SHELL);
      if (shell) return shell;
    }
    throw err;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  const fresh = await fetch(request);
  if (fresh && fresh.ok) cache.put(request, fresh.clone());
  return fresh;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // another origin (the Gemini API) is none of the cache's business
  if (url.origin !== self.location.origin) return;

  const path = url.pathname;
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request));
    return;
  }
  if (CACHE_FIRST.test(path) && !NETWORK_FIRST.test(path)) {
    event.respondWith(cacheFirst(request));
    return;
  }
  if (NETWORK_FIRST.test(path)) {
    event.respondWith(networkFirst(request));
    return;
  }
  event.respondWith(cacheFirst(request));
});
