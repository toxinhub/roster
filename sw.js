'use strict';

var CACHE_NAME = 'cctv-pjl-shell-v5';
var SHELL_FILES = [
  '/offline.html',
  '/pwa.css',
  '/pwa.js',
  '/favicon.svg',
  '/icons/roster-app.svg'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(function (cache) { return cache.addAll(SHELL_FILES); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (key) {
        return key.indexOf('cctv-pjl-shell-') === 0 && key !== CACHE_NAME;
      }).map(function (key) { return caches.delete(key); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache authentication, roster data, API configuration, or API traffic.
  if (url.pathname.indexOf('/api/') === 0 ||
      request.headers.has('Authorization') ||
      /^\/(?:api-config|api-client|auth)\.js$/.test(url.pathname)) return;

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(function () {
      return caches.match('/offline.html');
    }));
    return;
  }

  var isStatic = request.destination === 'style' ||
    request.destination === 'script' ||
    request.destination === 'image' ||
    request.destination === 'font' ||
    SHELL_FILES.indexOf(url.pathname) !== -1;
  if (!isStatic) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.match(request, { ignoreSearch: true }).then(function (cached) {
        var network = fetch(request).then(function (response) {
          if (response && response.ok && response.type === 'basic') {
            cache.put(request, response.clone()).catch(function () {});
          }
          return response;
        });
        return cached || network.catch(function () { return Response.error(); });
      });
    })
  );
});

self.addEventListener('push', function (event) {
  var payload = {};
  try { payload = event.data ? event.data.json() : {}; }
  catch (_) { payload = { body: event.data ? event.data.text() : '' }; }

  var title = String(payload.title || 'CCTV · PJL রোস্টার').slice(0, 90);
  var body = String(payload.body || 'রোস্টারে নতুন আপডেট আছে।').slice(0, 180);
  var target = '/';
  try {
    var candidate = new URL(payload.url || '/', self.location.origin);
    if (candidate.origin === self.location.origin) target = candidate.pathname + candidate.search + candidate.hash;
  } catch (_) {}

  event.waitUntil(self.registration.showNotification(title, {
    body: body,
    icon: '/icons/roster-app.svg',
    badge: '/icons/roster-app.svg',
    tag: String(payload.tag || 'cctv-pjl-roster').slice(0, 100),
    renotify: false,
    data: { url: target }
  }));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var target = '/';
  try {
    var candidate = new URL(event.notification.data && event.notification.data.url || '/', self.location.origin);
    if (candidate.origin === self.location.origin) target = candidate.href;
  } catch (_) {}

  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clients) {
    for (var i = 0; i < clients.length; i++) {
      var client = clients[i];
      if (new URL(client.url).origin === self.location.origin) {
        if ('navigate' in client) client.navigate(target);
        return client.focus();
      }
    }
    return self.clients.openWindow(target);
  }));
});
