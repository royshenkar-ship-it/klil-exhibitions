const C="kx-v28"; const FILES=["./","index.html","supabase.min.js","591.supabase.js","logo-full-blue.png","logo-full-white.png","manifest.json","icon-180.png","icon-512.png"];
self.addEventListener("install",e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()));});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C&&k!=="kx-logos2").map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener("fetch",e=>{
  const u=new URL(e.request.url);
  if(e.request.method==="GET"&&u.pathname.includes("/storage/v1/object/public/logos/")){
    // small logo thumbnails (~3 KB each): cache-first, keep at most 800 (~2.5 MB)
    e.respondWith(caches.open("kx-logos2").then(c=>c.match(e.request).then(hit=>hit||fetch(e.request).then(r=>{ if(r.ok){ c.put(e.request,r.clone()).then(()=>c.keys()).then(ks=>{ if(ks.length>800) Promise.all(ks.slice(0,ks.length-800).map(k=>c.delete(k))); }); } return r; }))));
    return;
  }
  if(e.request.method!=="GET"||u.origin!==location.origin) return;
  e.respondWith(fetch(e.request).then(r=>{if(r.ok){const cp=r.clone();caches.open(C).then(c=>c.put(e.request,cp));}return r;}).catch(()=>caches.match(e.request).then(r=>r||caches.match("index.html"))));
});
