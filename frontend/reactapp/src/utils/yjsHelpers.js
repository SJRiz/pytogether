import * as Y from 'yjs';

const B64_CHUNK_SIZE = 0x8000;

// Chunked base64 conversion avoids Function.prototype.apply stack overflows on large updates
export function uint8ToBase64(bytes) {
  if (!bytes || bytes.length === 0) return '';
  const chunks = [];
  for (let i = 0; i < bytes.length; i += B64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + B64_CHUNK_SIZE);
    chunks.push(String.fromCharCode.apply(null, slice));
  }
  return btoa(chunks.join(''));
}

export function base64ToUint8(b64) {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

// lib0 v1 empty updates are either 0 bytes or [0, 0]
export function isEmptyYjsUpdate(bytes) {
  if (!bytes || bytes.byteLength === 0) return true;
  return bytes.byteLength === 2 && bytes[0] === 0 && bytes[1] === 0;
}

export function mergePendingUpdates(updates) {
  if (!updates || updates.length === 0) return null;
  if (updates.length === 1) return updates[0];
  return Y.mergeUpdates(updates);
}

// Measure GC'd byte length matching server Redis state (client UndoManager disables GC on tracked types).
// Fast-paths below `gcCheckThreshold` so normal edits allocate no temporary Y.Doc.
export function getEffectiveYDocByteLength(ydoc, gcCheckThreshold = 0) {
  if (!ydoc) return 0;
  const raw = Y.encodeStateAsUpdate(ydoc);
  if (raw.byteLength < gcCheckThreshold) {
    return raw.byteLength;
  }
  const probe = new Y.Doc();
  try {
    Y.applyUpdate(probe, raw);
    return Y.encodeStateAsUpdate(probe).byteLength;
  } finally {
    probe.destroy();
  }
}

export function isJwtExpiringSoon(token, skewSeconds = 120, nowMs = Date.now()) {
  if (!token || typeof token !== 'string') return true;
  const parts = token.split('.');
  if (parts.length !== 3) return true;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const json = atob(padded);
    const payload = JSON.parse(json);
    if (typeof payload.exp !== 'number') return false;
    return payload.exp <= (nowMs / 1000) + skewSeconds;
  } catch {
    return true;
  }
}

// Apply minimal prefix/suffix diff when recovering unsynced text across a server epoch reset
export function applyTextReplacement(ydoc, targetText, origin = 'epoch-recovery') {
  const ytext = ydoc.getText('codetext');
  const current = ytext.toString();
  if (current === targetText) return false;

  let prefix = 0;
  const minLen = Math.min(current.length, targetText.length);
  while (prefix < minLen && current.charCodeAt(prefix) === targetText.charCodeAt(prefix)) {
    prefix++;
  }

  let currentEnd = current.length;
  let targetEnd = targetText.length;
  while (
    currentEnd > prefix &&
    targetEnd > prefix &&
    current.charCodeAt(currentEnd - 1) === targetText.charCodeAt(targetEnd - 1)
  ) {
    currentEnd--;
    targetEnd--;
  }

  ydoc.transact(() => {
    const deleteLen = currentEnd - prefix;
    if (deleteLen > 0) {
      ytext.delete(prefix, deleteLen);
    }
    const insertText = targetText.slice(prefix, targetEnd);
    if (insertText.length > 0) {
      ytext.insert(prefix, insertText);
    }
  }, origin);

  return true;
}

// Merge server state if epoch matches, otherwise flag epoch replacement so text isn't duplicated
export function reconcileServerSync({
  ydoc,
  currentEpoch,
  serverPayloadBytes,
  serverSvBytes,
  serverEpoch,
  hasUnsyncedEdits,
  epochMismatchFlag = false,
}) {
  const epochChanged = Boolean(
    epochMismatchFlag || (currentEpoch && serverEpoch && currentEpoch !== serverEpoch)
  );

  if (epochChanged) {
    const drawings = ydoc.getArray('drawings').toArray().filter((d) => !d?._liveId);
    return {
      action: 'replace_epoch',
      docEpoch: serverEpoch || null,
      preservedOfflineText: hasUnsyncedEdits ? ydoc.getText('codetext').toString() : null,
      preservedOfflineDrawings: hasUnsyncedEdits && drawings.length > 0 ? drawings : null,
      missingForServer: null,
    };
  }

  if (serverPayloadBytes && !isEmptyYjsUpdate(serverPayloadBytes)) {
    Y.applyUpdate(ydoc, serverPayloadBytes, 'server');
  }

  let missingForServer = null;
  if (serverSvBytes && serverSvBytes.byteLength > 0) {
    const diff = Y.encodeStateAsUpdate(ydoc, serverSvBytes);
    if (!isEmptyYjsUpdate(diff)) {
      missingForServer = diff;
    }
  }

  return {
    action: 'merged',
    docEpoch: serverEpoch || currentEpoch || null,
    preservedOfflineText: null,
    missingForServer,
  };
}
