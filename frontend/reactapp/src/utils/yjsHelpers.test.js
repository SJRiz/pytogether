import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import {
  uint8ToBase64,
  base64ToUint8,
  isEmptyYjsUpdate,
  mergePendingUpdates,
  getEffectiveYDocByteLength,
  isJwtExpiringSoon,
  applyTextReplacement,
  reconcileServerSync,
} from './yjsHelpers.js';

function makeJwt(expSeconds) {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(JSON.stringify({ user_id: 1, exp: expSeconds }));
  return `${header}.${payload}.sig`;
}

test('uint8ToBase64 and base64ToUint8 handle >100KB arrays without stack overflow', () => {
  const size = 120 * 1024;
  const input = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    input[i] = i & 0xff;
  }
  const encoded = uint8ToBase64(input);
  const decoded = base64ToUint8(encoded);
  assert.equal(decoded.length, size);
  assert.deepEqual(decoded, input);
});

test('isEmptyYjsUpdate identifies empty updates and non-empty updates', () => {
  assert.equal(isEmptyYjsUpdate(null), true);
  assert.equal(isEmptyYjsUpdate(new Uint8Array(0)), true);
  assert.equal(isEmptyYjsUpdate(new Uint8Array([0, 0])), true);

  const d = new Y.Doc();
  d.getText('codetext').insert(0, 'x');
  assert.equal(isEmptyYjsUpdate(Y.encodeStateAsUpdate(d)), false);
});

test('isJwtExpiringSoon detects expired, expiring, malformed, and valid tokens', () => {
  const nowMs = 1_700_000_000_000;
  const nowSec = nowMs / 1000;

  assert.equal(isJwtExpiringSoon(null, 120, nowMs), true);
  assert.equal(isJwtExpiringSoon('not-a-jwt', 120, nowMs), true);
  assert.equal(isJwtExpiringSoon(makeJwt(nowSec - 10), 120, nowMs), true);
  assert.equal(isJwtExpiringSoon(makeJwt(nowSec + 60), 120, nowMs), true);
  assert.equal(isJwtExpiringSoon(makeJwt(nowSec + 600), 120, nowMs), false);
});

test('reconcileServerSync merges matching epoch and recovers offline edits via state vector', () => {
  const serverDoc = new Y.Doc();
  serverDoc.getText('codetext').insert(0, 'print("hello")\n');

  // Client syncs initially
  const clientDoc = new Y.Doc();
  Y.applyUpdate(clientDoc, Y.encodeStateAsUpdate(serverDoc), 'server');

  // Disconnect: client edits offline AND server receives peer edit
  clientDoc.getText('codetext').insert(clientDoc.getText('codetext').length, 'x = 42\n');
  serverDoc.getText('codetext').insert(0, '# header\n');

  const res = reconcileServerSync({
    ydoc: clientDoc,
    currentEpoch: 'epoch-1',
    serverPayloadBytes: Y.encodeStateAsUpdate(serverDoc),
    serverSvBytes: Y.encodeStateVector(serverDoc),
    serverEpoch: 'epoch-1',
    hasUnsyncedEdits: true,
  });

  assert.equal(res.action, 'merged');
  assert.equal(res.docEpoch, 'epoch-1');
  assert.ok(res.missingForServer instanceof Uint8Array);
  assert.equal(isEmptyYjsUpdate(res.missingForServer), false);

  // Server applies client's missingForServer -> exact CRDT convergence without duplication
  Y.applyUpdate(serverDoc, res.missingForServer);
  assert.equal(clientDoc.getText('codetext').toString(), '# header\nprint("hello")\nx = 42\n');
  assert.equal(serverDoc.getText('codetext').toString(), clientDoc.getText('codetext').toString());

  // Re-syncing when already converged yields null missingForServer
  const res2 = reconcileServerSync({
    ydoc: clientDoc,
    currentEpoch: 'epoch-1',
    serverPayloadBytes: Y.encodeStateAsUpdate(serverDoc, Y.encodeStateVector(clientDoc)),
    serverSvBytes: Y.encodeStateVector(serverDoc),
    serverEpoch: 'epoch-1',
    hasUnsyncedEdits: false,
  });
  assert.equal(res2.action, 'merged');
  assert.equal(res2.missingForServer, null);
});

test('reconcileServerSync prevents text duplication on epoch mismatch and preserves offline edits', () => {
  const oldServer = new Y.Doc();
  oldServer.getText('codetext').insert(0, 'a = 1\nb = 2\n');

  const clientDoc = new Y.Doc();
  Y.applyUpdate(clientDoc, Y.encodeStateAsUpdate(oldServer), 'server');
  clientDoc.getText('codetext').insert(clientDoc.getText('codetext').length, 'c = 3\n');

  // Simulated Redis loss + DB fallback creating a brand-new Y.Doc epoch from plain text
  const newServer = new Y.Doc();
  newServer.getText('codetext').insert(0, 'a = 1\nb = 2\n');

  const res = reconcileServerSync({
    ydoc: clientDoc,
    currentEpoch: 'epoch-1',
    serverPayloadBytes: Y.encodeStateAsUpdate(newServer),
    serverSvBytes: Y.encodeStateVector(newServer),
    serverEpoch: 'epoch-2',
    hasUnsyncedEdits: true,
  });

  assert.equal(res.action, 'replace_epoch');
  assert.equal(res.docEpoch, 'epoch-2');
  assert.equal(res.preservedOfflineText, 'a = 1\nb = 2\nc = 3\n');

  // Rebuilding on the new epoch preserves 'c = 3' without duplicating 'a = 1\nb = 2\n'
  const replacementDoc = new Y.Doc();
  Y.applyUpdate(replacementDoc, Y.encodeStateAsUpdate(newServer), 'epoch-replace');
  applyTextReplacement(replacementDoc, res.preservedOfflineText, 'epoch-recovery');
  assert.equal(replacementDoc.getText('codetext').toString(), 'a = 1\nb = 2\nc = 3\n');
});

test('reconcileServerSync preserves unsynced offline drawings across epoch mismatch', () => {
  const oldServer = new Y.Doc();
  oldServer.getText('codetext').insert(0, 'x = 1\n');

  const clientDoc = new Y.Doc();
  Y.applyUpdate(clientDoc, Y.encodeStateAsUpdate(oldServer), 'server');
  clientDoc.getArray('drawings').push([
    { type: 'draw', color: '#EF4444', width: 2, points: [{ x: 1, y: 2 }, { x: 10, y: 20 }] },
    { type: 'draw', color: '#EF4444', width: 2, points: [{ x: 1, y: 2 }], _liveId: 'live_temp' },
  ]);

  const newServer = new Y.Doc();
  newServer.getText('codetext').insert(0, 'x = 1\n');

  const res = reconcileServerSync({
    ydoc: clientDoc,
    currentEpoch: 'epoch-1',
    serverPayloadBytes: Y.encodeStateAsUpdate(newServer),
    serverSvBytes: Y.encodeStateVector(newServer),
    serverEpoch: 'epoch-2',
    hasUnsyncedEdits: true,
  });

  assert.equal(res.action, 'replace_epoch');
  assert.equal(res.preservedOfflineDrawings?.length, 1);
  assert.equal(res.preservedOfflineDrawings[0].color, '#EF4444');
});

test('mergePendingUpdates collapses multiple updates cleanly', () => {
  const d = new Y.Doc();
  const updates = [];
  d.on('update', (u) => updates.push(u));
  d.getText('codetext').insert(0, 'def f():\n');
  d.getText('codetext').insert(9, '    return 1\n');

  const merged = mergePendingUpdates(updates);
  const target = new Y.Doc();
  Y.applyUpdate(target, merged);
  assert.equal(target.getText('codetext').toString(), 'def f():\n    return 1\n');
});

test('getEffectiveYDocByteLength reflects server GC size after deleting drawings under UndoManager', () => {
  const doc = new Y.Doc();
  const ydrawings = doc.getArray('drawings');
  const um = new Y.UndoManager(ydrawings);

  try {
    for (let s = 0; s < 10; s++) {
      const pts = Array.from({ length: 80 }, (_, i) => ({ x: i * 4, y: s * 15 }));
      ydrawings.push([{ type: 'draw', color: '#EF4444', width: 2, points: pts }]);
      um.stopCapturing();
    }
    const before = getEffectiveYDocByteLength(doc, 0);
    assert.ok(before > 5000);

    ydrawings.delete(0, ydrawings.length);
    um.stopCapturing();

    // Raw local doc retains UndoManager items (>5KB), while effective GC size drops to <100B
    assert.ok(Y.encodeStateAsUpdate(doc).byteLength > 5000);
    const after = getEffectiveYDocByteLength(doc, 1000);
    assert.ok(after < 100, `expected effective GC size <100B, got ${after}`);
  } finally {
    um.destroy();
    doc.destroy();
  }
});
