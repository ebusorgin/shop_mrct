/* Web Push офиса: показываем уведомление и просим открытую вкладку проиграть звук. */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = data.title || 'MIX markt CRM';
  const body = data.body || '';
  const url = data.url || '/sheet-changes';
  const tag = data.id ? 'mixmarkt-' + data.id : 'mixmarkt';

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const visible = windows.filter((client) => client.visibilityState === 'visible');
      const focused = visible.find((client) => client.focused);
      await self.registration.showNotification(title, {
        body,
        tag,
        renotify: true,
        // Сфокусированная вкладка проиграет свой звук; иначе — системный звук уведомления.
        silent: Boolean(focused),
        data: { url, id: data.id || null },
      });
      for (const client of visible) {
        client.postMessage({ type: 'push-received', title, body, id: data.id || null });
      }
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/sheet-changes';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        if ('focus' in client) {
          if ('navigate' in client) {
            try {
              await client.navigate(url);
            } catch {
              /* вкладка уже на нужной странице */
            }
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
      return undefined;
    })()
  );
});
