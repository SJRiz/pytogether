const DB_NAME = 'pytogether-ydoc-db';
const DB_VERSION = 1;
const STORE_NAME = 'projects';

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      resolve(null);
      return;
    }
    try {
      const request = window.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'projectId' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    } catch (err) {
      reject(err);
    }
  });
}

function normalizeStateBytes(raw) {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

export async function loadPersistedYDoc(projectId) {
  if (!projectId) return null;
  let db = null;
  try {
    db = await openDatabase();
    if (!db) return null;
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(String(projectId));
      req.onsuccess = () => {
        const rec = req.result;
        if (!rec) {
          resolve(null);
          return;
        }
        const state = normalizeStateBytes(rec.state);
        if (!state || state.byteLength === 0) {
          resolve(null);
          return;
        }
        resolve({
          projectId: rec.projectId,
          state,
          docEpoch: rec.docEpoch || null,
          unsynced: Boolean(rec.unsynced),
          updatedAt: rec.updatedAt || 0,
        });
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export async function savePersistedYDoc(projectId, { state, docEpoch, unsynced }) {
  if (!projectId || !state || state.byteLength === 0) return false;
  let db = null;
  try {
    db = await openDatabase();
    if (!db) return false;
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({
        projectId: String(projectId),
        state: new Uint8Array(state),
        docEpoch: docEpoch || null,
        unsynced: Boolean(unsynced),
        updatedAt: Date.now(),
      });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export async function clearPersistedYDoc(projectId) {
  if (!projectId) return false;
  let db = null;
  try {
    db = await openDatabase();
    if (!db) return false;
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(String(projectId));
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  } catch {
    return false;
  } finally {
    db?.close();
  }
}
