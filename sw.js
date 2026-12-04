// Grafik OSK – obsługa powiadomień w telefonie (bez zapisywania strony w pamięci podręcznej)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const okna = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const o of okna) { if ('focus' in o) return o.focus(); }
    if (self.clients.openWindow) return self.clients.openWindow('./');
  })());
});
// powiadomienia push (przychodzą także przy zamkniętym programie)
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { b: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.t || 'Grafik OSK', {
    body: d.b || '', tag: d.tag || 'grafik', renotify: true, icon: 'icon-192.png', badge: 'icon-192.png' }));
});
