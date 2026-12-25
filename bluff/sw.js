/* Bluff offline worker: game opens without internet after the first visit. */
const V='bluff-v6';
const CORE=['./','index.html','manifest.webmanifest','icon-192.png','icon-512.png',
 'media/walnut.webp','media/ava-f1.jpg','media/ava-f2.jpg','media/ava-f3.jpg','media/ava-f4.jpg',
 'media/bg-bahadurabad.jpg','media/bg-luckyone.jpg','media/bg-shaadi.jpg',
 'media/do-darya.jpg','media/hilal-park.jpg','media/sea-rocks.jpg','media/sea-sunset.jpg',
 'media/amb-do-darya.m4a','media/amb-hilal-park.m4a','media/amb-sea-rocks.m4a'];
self.addEventListener('install',e=>{self.skipWaiting();
  e.waitUntil(caches.open(V).then(c=>Promise.all(CORE.map(u=>c.add(u).catch(()=>{})))));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==V).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET'||r.headers.has('range'))return;
  const u=new URL(r.url);
  if(r.mode==='navigate'||u.pathname.endsWith('/index.html')||u.pathname.endsWith('/bluff/')){ // fresh game when online, saved copy when offline
    e.respondWith(fetch(r).then(res=>{const cp=res.clone();caches.open(V).then(c=>c.put('index.html',cp));return res;}).catch(()=>caches.match('index.html')));return;}
  if(u.origin===location.origin||/fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)){
    e.respondWith(caches.match(r).then(hit=>hit||fetch(r).then(res=>{if(res.ok||res.type==='opaque'){const cp=res.clone();caches.open(V).then(c=>c.put(r,cp));}return res;})));}
});
