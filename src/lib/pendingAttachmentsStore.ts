// Lightweight IndexedDB draft store for pending chat attachments and Android Web Share Target payloads
// so files/PDFs survive mobile browser tab reloads, discards, or OS share-sheet launches.

export interface PendingAttachmentDraft {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  stagedId?: string;
  blob?: Blob;
  base64?: string;
  preview?: string;
  optimizedNote?: string;
  savedAt: number;
}

const DB_NAME = 'larua_pending_attachments_v1';
const STORE_NAME = 'drafts';
export const SHARED_TEXT_DRAFT_ID = '__larua_shared_text__';
const MAX_DRAFT_AGE_MS = 30 * 60 * 1000;
const MAX_PERSISTED_DRAFTS = 8;

function openDraftDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof window === 'undefined' || !window.indexedDB) {
        resolve(null);
        return;
      }
      const req = window.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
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

export async function savePendingAttachmentsDraft(items: PendingAttachmentDraft[]): Promise<void> {
  const db = await openDraftDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const existingReq = store.getAllKeys();
      existingReq.onsuccess = () => {
        const keys = Array.isArray(existingReq.result) ? existingReq.result : [];
        for (const k of keys) {
          if (k !== SHARED_TEXT_DRAFT_ID) store.delete(k);
        }
        const bounded = items.slice(0, MAX_PERSISTED_DRAFTS);
        for (const item of bounded) {
          if (!item || item.id === SHARED_TEXT_DRAFT_ID) continue;
          // Avoid duplicating huge raw base64 strings when we already have a stagedId or Blob
          const slim: PendingAttachmentDraft = {
            id: item.id,
            name: item.name,
            mimeType: item.mimeType,
            size: item.size,
            stagedId: item.stagedId,
            blob: item.stagedId ? undefined : item.blob,
            base64: !item.stagedId && !item.blob && item.base64 && item.base64.length < 2 * 1024 * 1024 ? item.base64 : undefined,
            preview: item.preview && item.preview.length < 256 * 1024 ? item.preview : undefined,
            optimizedNote: item.optimizedNote,
            savedAt: Date.now()
          };
          store.put(slim);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Best-effort draft persistence only
  } finally {
    try {
      db.close();
    } catch {}
  }
}

export async function loadPendingAttachmentsDraft(): Promise<PendingAttachmentDraft[]> {
  const db = await openDraftDb();
  if (!db) return [];
  try {
    return await new Promise<PendingAttachmentDraft[]>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const now = Date.now();
        const rows = Array.isArray(req.result) ? (req.result as PendingAttachmentDraft[]) : [];
        resolve(
          rows.filter(
            (r) => r && r.id !== SHARED_TEXT_DRAFT_ID && r.name && now - (r.savedAt || 0) < MAX_DRAFT_AGE_MS
          )
        );
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  } finally {
    try {
      db.close();
    } catch {}
  }
}

export async function loadAndClearSharedTextDraft(): Promise<string> {
  const db = await openDraftDb();
  if (!db) return '';
  try {
    return await new Promise<string>((resolve) => {
      let text = '';
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(SHARED_TEXT_DRAFT_ID);
      req.onsuccess = () => {
        const rec = req.result as PendingAttachmentDraft | undefined;
        if (rec && typeof rec.base64 === 'string' && Date.now() - (rec.savedAt || 0) < MAX_DRAFT_AGE_MS) {
          text = rec.base64.trim();
        }
        store.delete(SHARED_TEXT_DRAFT_ID);
      };
      tx.oncomplete = () => resolve(text);
      tx.onerror = () => resolve(text);
      tx.onabort = () => resolve(text);
    });
  } catch {
    return '';
  } finally {
    try {
      db.close();
    } catch {}
  }
}

export async function clearPendingAttachmentsDraft(): Promise<void> {
  const db = await openDraftDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Best-effort cleanup
  } finally {
    try {
      db.close();
    } catch {}
  }
}
