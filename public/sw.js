const CACHE="fross-shell-v47";
const SHELL=["/","/index.html","/firebase-app.js","/chat-features.js","/voice-calls.js","/space-ui.css","/manifest.webmanifest","/fross-icon.webp","/fross-mascot.webp"];
self.addEventListener("install",event=>event.waitUntil((async()=>{
 const cache=await caches.open(CACHE);
 await Promise.all(SHELL.map(async path=>{try{await cache.add(path)}catch(error){console.warn("FROSS cache skipped",path,error)}}));
})()));
self.addEventListener("activate",event=>event.waitUntil((async()=>{
 const keys=await caches.keys();
 await Promise.all(keys.filter(key=>key.startsWith("fross-shell-")&&key!==CACHE).map(key=>caches.delete(key)));
 await self.clients.claim();
})()));
self.addEventListener("message",event=>{if(event.data?.type==="SKIP_WAITING")self.skipWaiting()});
function cacheResponse(request,response,event){
 if(!response.ok)return;
 let copy;
 try{copy=response.clone()}catch(error){console.warn("FROSS cache clone skipped:",error);return}
 event.waitUntil(caches.open(CACHE).then(cache=>cache.put(request,copy)).catch(error=>console.warn("FROSS cache write skipped:",error)));
}
self.addEventListener("fetch",event=>{
 const request=event.request,url=new URL(request.url);
 if(request.method!=="GET"||url.origin!==self.location.origin)return;
 if(url.pathname.startsWith("/__/auth/")||url.pathname.startsWith("/auth-google/")||url.pathname.startsWith("/v1/")||url.pathname.startsWith("/google.firestore.v1.Firestore/"))return;
 if(request.mode==="navigate"){
  event.respondWith(fetch(request).then(response=>{
   cacheResponse("/index.html",response,event);return response;
  }).catch(()=>caches.match("/index.html")));
  return;
 }
 const appCode=/\.(?:js|css)$/i.test(url.pathname);
 if(appCode){
  event.respondWith(fetch(request).then(response=>{
   cacheResponse(request,response,event);return response;
  }).catch(()=>caches.match(request)));
  return;
 }
 event.respondWith(caches.match(request).then(cached=>{
  if(cached)return cached;
  return fetch(request).then(response=>{
   cacheResponse(request,response,event);return response;
  });
 }));
});