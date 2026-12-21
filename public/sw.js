const PENDING_DB_NAME = 'larua_pending_attachments_v1';
const PENDING_STORE_NAME = 'drafts';
const SHARED_TEXT_ID = '__larua_shared_text__';
const MAX_SHARED_FILES = 8;
const MAX_SHARED_FILE_BYTES = 10 * 1024 * 1024;

function inferSharedMimeType(name, rawType) {
  const clean = typeof rawType === 'string' ? rawType.split(';')[0].trim().toLowerCase() : '';
  if (clean && clean !== 'application/octet-stream') {
    return clean === 'image/jpg' ? 'image/jpeg' : clean;
  }
  const ext = (typeof name === 'string' ? name.split('.').pop() : '').toLowerCase();
  const map = {
    pdf: 'application/pdf',
    txt: 'text/plain',
    log: 'text/plain',
    md: 'text/markdown',
    json: 'application/json',
    csv: 'text/csv',
    xml: 'text/xml',
    html: 'text/html',
    css: 'text/css',
    js: 'text/javascript',
    jsx: 'text/javascript',
    ts: 'text/plain',
    tsx: 'text/plain',
    py: 'text/x-python',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  };
  return map[ext] || clean || 'application/octet-stream';
}

function openPendingDb() {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(PENDING_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PENDING_STORE_NAME)) {
          db.createObjectStore(PENDING_STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function persistSharedTargetPayload(formData) {
  const db = await openPendingDb();
  if (!db) return { savedFiles: 0, savedText: false, error: 'storage_unavailable' };
  let savedFiles = 0;
  let savedText = false;
  let skippedOversize = 0;

  try {
    const rawFiles = formData.getAll('files');
    const records = [];
    const now = Date.now();

    for (const item of rawFiles) {
      if (records.length >= MAX_SHARED_FILES) break;
      if (!item || typeof item === 'string' || typeof item.size !== 'number') continue;
      if (item.size === 0) continue;
      if (item.size > MAX_SHARED_FILE_BYTES) {
        skippedOversize += 1;
        continue;
      }
      const name = (item.name && String(item.name).trim()) || `shared_file_${records.length + 1}`;
      const mimeType = inferSharedMimeType(name, item.type);
      records.push({
        id: `share_${now}_${records.length}_${Math.random().toString(36).slice(2, 8)}`,
        name,
        mimeType,
        size: item.size,
        blob: item,
        savedAt: now
      });
    }

    const title = String(formData.get('title') || '').trim();
    const text = String(formData.get('text') || '').trim();
    const url = String(formData.get('url') || '').trim();
    const parts = [];
    if (title && !text.includes(title)) parts.push(title);
    if (text) parts.push(text);
    if (url && !text.includes(url)) parts.push(url);
    const combinedText = parts.join('\n').trim();

    await new Promise((resolve) => {
      const tx = db.transaction(PENDING_STORE_NAME, 'readwrite');
      const store = tx.objectStore(PENDING_STORE_NAME);
      for (const rec of records) {
        store.put(rec);
        savedFiles += 1;
      }
      if (combinedText) {
        store.put({
          id: SHARED_TEXT_ID,
          name: SHARED_TEXT_ID,
          mimeType: 'text/plain',
          size: combinedText.length,
          base64: combinedText,
          savedAt: now
        });
        savedText = true;
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });

    return { savedFiles, savedText, skippedOversize };
  } catch {
    return { savedFiles: 0, savedText: false, error: 'share_parse_failed' };
  } finally {
    try {
      db.close();
    } catch {}
  }
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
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

// Handle Android/OS Web Share Target POSTs locally into IndexedDB, then redirect cleanly into the chat input.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'POST') return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin || url.pathname !== '/share-target') return;

  event.respondWith(
    (async () => {
      try {
        const formData = await req.formData();
        const result = await persistSharedTargetPayload(formData);
        const target =
          result.skippedOversize > 0 && result.savedFiles === 0
            ? '/?shared=oversize'
            : result.error
            ? '/?shared=error'
            : '/?shared=1';
        return Response.redirect(target, 303);
      } catch {
        return Response.redirect('/?shared=error', 303);
      }
    })()
  );
});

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
