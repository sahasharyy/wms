// Сервіс-воркер веб-версії складу: після першого відкриття з мережею застосунок запускається без неї.
// Це шаблон: scripts/build-sklad-web.ts підставляє версію, ім'я головного скрипта і перелік файлів із SHA-256.
//
// Нова версія завантажується цілком або ніяк: доки хоч один файл не збігся з переліком, працює стара.
// Перемикання — лише за кнопкою в застосунку (SKIP_WAITING) або коли його закрито: стара сторінка ще
// довантажує свої екрани, і видаляти їх під нею не можна.
// Запити до Supabase (інший сайт) сюди не потрапляють: дані живуть у локальній базі, не в цьому кеші.
const VERSION = '__VERSION__';
const ENTRY = '__ENTRY__';
/** Шлях → SHA-256 вмісту. */
const ASSETS = __ASSETS__;

const PREFIX = 'wms-sklad-';
const CACHE = PREFIX + VERSION;
const SHELL = '/';
const PARALLEL = 6;

async function sha256(response) {
  const digest = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function storeAsset(cache, path, hash) {
  // Незмінений файл беремо з попередньої версії: оновлення не тягне все заново мобільним інтернетом.
  const known = await caches.match(path);
  if (known && (await sha256(known)) === hash) return cache.put(path, known);
  const fresh = await fetch(path, { cache: 'no-cache' });
  // Cloudflare Pages на невідомий шлях віддає index.html з кодом 200, тож самого статусу замало.
  if (!fresh.ok || (await sha256(fresh)) !== hash) throw new Error(`Файл не збігається з версією ${VERSION}: ${path}`);
  return cache.put(path, fresh);
}

async function storeShell(cache) {
  const page = await fetch(SHELL, { cache: 'no-cache' });
  if (!page.ok || !(await page.clone().text()).includes(ENTRY)) throw new Error(`Сторінка не від версії ${VERSION}`);
  await cache.put(SHELL, page);
}

async function install() {
  const cache = await caches.open(CACHE);
  try {
    const queue = Object.entries(ASSETS);
    const worker = async () => {
      for (let next = queue.pop(); next; next = queue.pop()) await storeAsset(cache, next[0], next[1]);
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    await storeShell(cache);
  } catch (error) {
    await caches.delete(CACHE);
    throw error;
  }
}

async function activate() {
  for (const name of await caches.keys()) if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
  await self.clients.claim();
}

/** Safari просить звук частинами (Range) і не грає його, якщо у відповідь приходить увесь файл із кодом 200. */
async function partial(response, range) {
  const match = /^bytes=(\d+)-(\d*)$/.exec(range);
  if (!match) return response;
  const body = await response.arrayBuffer();
  const start = Number(match[1]);
  const end = Math.min(match[2] ? Number(match[2]) : body.byteLength - 1, body.byteLength - 1);
  const headers = new Headers(response.headers);
  if (start > end) {
    headers.set('Content-Range', `bytes */${body.byteLength}`);
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Range', `bytes ${start}-${end}/${body.byteLength}`);
  headers.set('Content-Length', String(end - start + 1));
  return new Response(body.slice(start, end + 1), { status: 206, headers });
}

async function respond(request, path) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(path);
  if (!cached) return fetch(request);
  const range = request.headers.get('range');
  return range ? partial(cached, range) : cached;
}

self.addEventListener('install', (event) => event.waitUntil(install()));
self.addEventListener('activate', (event) => event.waitUntil(activate()));
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') void self.skipWaiting();
});
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Будь-яка адреса застосунку (/scan, /queue …) — та сама сторінка.
  if (request.mode === 'navigate') event.respondWith(respond(request, SHELL));
  else if (Object.hasOwn(ASSETS, url.pathname)) event.respondWith(respond(request, url.pathname));
});
