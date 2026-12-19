'use strict';

var CACHE_NAME='cctv-pjl-shell-v3';
var SHELL_FILES=[
  '/offline.html',
  '/pwa.css',
  '/pwa.js',
  '/favicon.svg',
  '/icons/roster-app.svg',
  '/icons/roster-app-192.png',
  '/icons/roster-app-512.png'
];

self.addEventListener('install',function(event){
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(function(cache){return cache.addAll(SHELL_FILES);})
      .then(function(){return self.skipWaiting();})
  );
});

self.addEventListener('activate',function(event){
  event.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(keys.filter(function(key){
        return key.indexOf('cctv-pjl-shell-')===0 && key!==CACHE_NAME;
      }).map(function(key){return caches.delete(key);}));
    }).then(function(){return self.clients.claim();})
  );
});

self.addEventListener('fetch',function(event){
  var request=event.request;
  if(request.method!=='GET') return;

  var url=new URL(request.url);
  if(url.origin!==self.location.origin) return;

  // Never intercept or cache API/authentication traffic or requests carrying credentials.
  if(url.pathname.indexOf('/api/')===0 || request.headers.has('Authorization')) return;

  // Keep API configuration and authentication code fresh; offline navigation
  // intentionally falls back to the informational page instead of stale app data.
  if(/^\/(?:api-config|api-client|auth)\.js$/.test(url.pathname)) return;

  if(request.mode==='navigate'){
    event.respondWith(
      fetch(request).catch(function(){
        return caches.match('/offline.html');
      })
    );
    return;
  }

  var isStatic=request.destination==='style' ||
    request.destination==='script' ||
    request.destination==='image' ||
    request.destination==='font' ||
    SHELL_FILES.indexOf(url.pathname)!==-1;

  if(!isStatic) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(function(cache){
      var cachedPromise=cache.match(request,{ignoreSearch:true});
      var networkPromise=fetch(request).then(function(response){
        if(response && response.ok && response.type==='basic'){
          cache.put(request,response.clone()).catch(function(){});
        }
        return response;
      });
      return cachedPromise.then(function(cached){
        return cached || networkPromise.catch(function(){return Response.error();});
      });
    })
  );
});
