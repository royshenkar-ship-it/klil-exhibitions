const C="kx-v57"; const FILES=["./","index.html","supabase.min.js","591.supabase.js","logo-full-blue.png","logo-full-white.png","manifest.json","icon-180.png","icon-512.png"];
self.addEventListener("install",e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()));});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C&&k!=="kx-logos2"&&k!=="kx-video").map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener("fetch",e=>{
  const u=new URL(e.request.url);
  if(e.request.method==="GET"&&u.pathname.includes("/storage/v1/object/public/logos/")){
    // small logo thumbnails (~3 KB each): cache-first, keep at most 800 (~2.5 MB)
    e.respondWith(caches.open("kx-logos2").then(c=>c.match(e.request).then(hit=>hit||fetch(e.request).then(r=>{ if(r.ok){ c.put(e.request,r.clone()).then(()=>c.keys()).then(ks=>{ if(ks.length>800) Promise.all(ks.slice(0,ks.length-800).map(k=>c.delete(k))); }); } return r; }))));
    return;
  }
  if(e.request.method!=="GET"||u.origin!==location.origin) return;
  if(u.pathname.endsWith(".mp4")) return; // the Klil video: the page keeps its own copy (kx-video cache), never the app cache
  e.respondWith(fetch(e.request).then(r=>{if(r.ok){const cp=r.clone();caches.open(C).then(c=>c.put(e.request,cp));}return r;}).catch(()=>caches.match(e.request).then(r=>r||caches.match("index.html"))));
});
// phone notifications (Web Push): show, and open the app on the note when tapped
self.addEventListener("push",e=>{ let d={}; try{ d=e.data?e.data.json():{}; }catch(x){ d={title:"Klil Fairs",body:e.data?e.data.text():""}; }
  e.waitUntil(self.registration.showNotification(d.title||"Klil Fairs",{body:d.body||"",tag:d.tag||undefined,renotify:!!d.tag,data:{url:d.url||"./"},icon:"icon-180.png",badge:"icon-180.png",vibrate:[180,90,180]})); });
self.addEventListener("notificationclick",e=>{ e.notification.close(); const url=(e.notification.data&&e.notification.data.url)||"./";
  e.waitUntil(clients.matchAll({type:"window",includeUncontrolled:true}).then(cs=>{ for(const c of cs){ if("focus" in c){ c.postMessage({open:url}); return c.focus(); } } return clients.openWindow(url); })); });
