import { uint8ToBase64, base64ToUint8 } from './yjsHelpers';

const DB_NAME = 'pytogether-ydoc-db';
const DB_VERSION = 1;
const STORE_NAME = 'projects';
const BACKUP_PREFIX = 'pytogether:pending_ydoc:';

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

// Synchronous backup for fast reloads where an async IndexedDB write might get aborted
export function saveEmergencyLocalBackup(projectId, { state, docEpoch }) {
  if (typeof window === 'undefined' || !window.localStorage || !projectId || !state || state.byteLength === 0) {
    return false;
  }
  try {
    window.localStorage.setItem(
      `${BACKUP_PREFIX}${projectId}`,
      JSON.stringify({
        stateB64: uint8ToBase64(state),
        docEpoch: docEpoch || null,
        updatedAt: Date.now(),
      })
    );
    return true;
  } catch {
    return false;
  }
}

export function loadEmergencyLocalBackup(projectId) {
  if (typeof window === 'undefined' || !window.localStorage || !projectId) return null;
  try {
    const raw = window.localStorage.getItem(`${BACKUP_PREFIX}${projectId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.stateB64) return null;
    const state = base64ToUint8(parsed.stateB64);
    if (!state || state.byteLength === 0) return null;
    return {
      projectId: String(projectId),
      state,
      docEpoch: parsed.docEpoch || null,
      unsynced: true,
      updatedAt: parsed.updatedAt || 0,
    };
  } catch {
    return null;
  }
}

export function clearEmergencyLocalBackup(projectId) {
  if (typeof window === 'undefined' || !window.localStorage || !projectId) return;
  try {
    window.localStorage.removeItem(`${BACKUP_PREFIX}${projectId}`);
  } catch {
    // Ignore storage errors
  }
}

export async function loadPersistedYDoc(projectId) {
  if (!projectId) return null;
  const backup = loadEmergencyLocalBackup(projectId);
  let idbRecord = null;
  let db = null;
  try {
    db = await openDatabase();
    if (db) {
      idbRecord = await new Promise((resolve) => {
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
    }
  } catch {
    idbRecord = null;
  } finally {
    db?.close();
  }

  if (backup && (!idbRecord || backup.updatedAt >= idbRecord.updatedAt)) {
    return backup;
  }
  return idbRecord;
}

export async function savePersistedYDoc(projectId, { state, docEpoch, unsynced }) {
  if (!unsynced && projectId) {
    clearEmergencyLocalBackup(projectId);
  }
  if (!projectId || !state || state.byteLength === 0) return false;
  let db = null;
  try {
    db = await openDatabase();
    if (!db) return false;
    const saved = await new Promise((resolve) => {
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
    return saved;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export async function clearPersistedYDoc(projectId) {
  clearEmergencyLocalBackup(projectId);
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
