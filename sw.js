/* Guarda la app para que abra rápido y sin conexión, y recibe texto compartido desde otras apps.
   Las llamadas a la IA siempre van a internet. */
const CACHE = 'voznota-v0.2.1';
const FILES = ['./', 'index.html', 'styles.css', 'app.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== 'vn-share').map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
async function handleShare(req) {
  let title = '', text = '';
  try {
    const fd = await req.formData();
    title = fd.get('title') || '';
    text = [fd.get('text'), fd.get('url')].filter(Boolean).join('\n');
    for (const f of fd.getAll('files')) {
      if (f && typeof f.text === 'function' && (/^text\//.test(f.type) || /\.txt$/i.test(f.name || ''))) {
        text += (text ? '\n\n' : '') + (await f.text());
        if (!title && f.name) title = f.name.replace(/\.[^.]+$/, '');
      }
    }
  } catch (e) {}
  const c = await caches.open('vn-share');
  await c.put('./__shared', new Response(JSON.stringify({ title, text }), { headers: { 'content-type': 'application/json' } }));
  return Response.redirect('./?shared=1', 303);
}
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin) return;
  if (e.request.method === 'POST' && u.pathname.endsWith('/share-target')) { e.respondWith(handleShare(e.request)); return; }
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request).then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request)));
});
