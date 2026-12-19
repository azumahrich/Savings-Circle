// Lets the browser install the site as an app. It never stores payment or account data:
// every request goes to the network so balances and payments are never out of date.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  e.respondWith(fetch(e.request));
});
