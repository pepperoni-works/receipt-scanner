const CACHE_NAME = 'receipt-scanner-v28';
const FONT = 'https://cdn.jsdelivr.net/npm/@fontsource/';

// 手動更新トリガー（クライアント側からpostMessage）
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

// アプリ本体。?v= は index.html と同じ番号にそろえる
const ASSETS = ['./', './index.html', './style.css?v=23', './app.js?v=36', './scanner.js?v=12', './queue.js?v=3', './manifest.json',
  './icons/pepperoniworks_black.png', './icons/pepperoniworks_white.png'];
// 外部ライブラリ・フォント（取れなくてもアプリの更新は止めない）
const EXTERNAL = [
  'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',
  'https://cdn.jsdelivr.net/npm/heic-to@1.4.2/dist/iife/heic-to.js',
  'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js',
  FONT + 'line-seed-jp@6.0.0/400.css', FONT + 'line-seed-jp@6.0.0/700.css',
  FONT + 'rajdhani@6.0.0/500.css', FONT + 'rajdhani@6.0.0/700.css'
];

self.addEventListener('install', (e) => {
  // skipWaiting はしない（作業中なら待ち、そうでなければアプリ側が切り替える）
  e.waitUntil(caches.open(CACHE_NAME).then(async (c) => {
    await c.addAll(ASSETS.map(u => new Request(u, { cache: 'no-cache' })));
    await Promise.allSettled(EXTERNAL.map(u => fetch(u, { mode: 'no-cors' }).then(r => c.put(u, r))));
  }));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))).then(() => self.clients.claim())
  );
});

const saveCopy = (req, res) => {
  if (res && (res.ok || res.type === 'opaque')) { const clone = res.clone(); caches.open(CACHE_NAME).then(c => c.put(req, clone)); }
  return res;
};

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET') return;
  if (url.hostname === 'api.anthropic.com' || url.hostname.endsWith('google.com') || url.hostname.endsWith('googleusercontent.com')) return;

  // 画面のHTML：最新を取りに行く。電波が弱くて3秒返らなければ手元の版で開く
  if (req.mode === 'navigate' || url.pathname.endsWith('/index.html')) {
    e.respondWith((async () => {
      const cached = await caches.match('./index.html');
      const net = fetch(req.url, { cache: 'no-cache' }).then(res => { if (res.ok) saveCopy('./index.html', res); return res; });
      if (!cached) return net;
      const slow = new Promise(r => setTimeout(() => r(cached), 3000));
      return Promise.race([net.catch(() => cached), slow]);
    })());
    return;
  }
  // それ以外（番号付きのapp.js・CSS、ライブラリ、フォント、画像）は中身が変わらないので手元を優先
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => saveCopy(req, res))));
});
