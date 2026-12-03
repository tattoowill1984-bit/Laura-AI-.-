const CACHE_NAME = 'larua-autonomous-cache-v2';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      // Clean up legacy periodic sync tags if present
      if ('periodicSync' in self.registration) {
        try {
          const tags = await self.registration.periodicSync.getTags();
          for (const tag of tags) {
            await self.registration.periodicSync.unregister(tag);
          }
        } catch {}
      }
    })()
  );
});

// Periodic background health check loop while worker is active
setInterval(() => {
  performHealthCheck();
}, 60000);

async function performHealthCheck() {
  try {
    await fetch('/api/status');
  } catch {}
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let data = {};
      try {
        data = event.data ? event.data.json() : {};
      } catch {
        const text = event.data ? event.data.text() : '';
        data = text ? { body: text } : {};
      }

      const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : 'Larua Reminder';
      const body = typeof data.body === 'string' && data.body.trim() ? data.body.trim() : 'You have a due reminder.';
      const tag = typeof data.tag === 'string' && data.tag.trim() ? data.tag.trim() : 'larua-reminder';
      const targetUrl = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/';

      await self.registration.showNotification(title, {
        body,
        tag,
        renotify: true,
        requireInteraction: true,
        data: {
          url: targetUrl,
          reminderId: data.reminderId || null,
          triggeredAt: data.triggeredAt || null
        }
      });
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = event.notification?.data?.url;
  const targetUrl = typeof rawUrl === 'string' && rawUrl.startsWith('/') ? rawUrl : '/';

  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of allClients) {
        if ('focus' in client) {
          await client.focus();
          if ('navigate' in client && client.url !== new URL(targetUrl, self.location.origin).href) {
            try {
              await client.navigate(targetUrl);
            } catch {}
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })()
  );
});


