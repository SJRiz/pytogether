import * as Y from 'yjs';

const B64_CHUNK_SIZE = 0x8000;

/**
 * Convert a Uint8Array to base64 in fixed-size chunks so large Y.js updates
 * never trigger Function.prototype.apply stack overflow.
 */
export function uint8ToBase64(bytes) {
  if (!bytes || bytes.length === 0) return '';
  const chunks = [];
  for (let i = 0; i < bytes.length; i += B64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + B64_CHUNK_SIZE);
    chunks.push(String.fromCharCode.apply(null, slice));
  }
  return btoa(chunks.join(''));
}

/**
 * Decode a base64 string into a Uint8Array.
 */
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

/**
 * Returns true if a Y.js binary update carries no state changes
 * (empty buffer or canonical 2-byte lib0 empty update [0, 0]).
 */
export function isEmptyYjsUpdate(bytes) {
  if (!bytes || bytes.byteLength === 0) return true;
  return bytes.byteLength === 2 && bytes[0] === 0 && bytes[1] === 0;
}

/**
 * Merge a non-empty list of Y.js binary updates into one update.
 */
export function mergePendingUpdates(updates) {
  if (!updates || updates.length === 0) return null;
  if (updates.length === 1) return updates[0];
  return Y.mergeUpdates(updates);
}

/**
 * Check whether a JWT access token is missing, malformed, or expiring within skewSeconds.
 */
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

/**
 * Apply a minimal common-prefix/suffix text replacement to a Y.Doc's codetext
 * when recovering unsynced offline edits across a rare server epoch reset.
 */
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

/**
 * Reconcile a server sync / sync_step2 payload against the client Y.Doc using
 * epoch verification and bidirectional Y.js state-vector diffing.
 */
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
    return {
      action: 'replace_epoch',
      docEpoch: serverEpoch || null,
      preservedOfflineText: hasUnsyncedEdits ? ydoc.getText('codetext').toString() : null,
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
