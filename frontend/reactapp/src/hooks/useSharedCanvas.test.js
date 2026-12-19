import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness';
import { LIVE_STROKE_INTERVAL_MS, renderCanvasStrokes } from './useSharedCanvas.js';

function createMockCtx(width = 800, height = 600) {
  const strokes = [];
  let currentPath = [];
  let cleared = false;

  const ctx = {
    canvas: { width, height },
    lineCap: 'butt',
    lineJoin: 'miter',
    lineWidth: 1,
    strokeStyle: '#000000',
    globalCompositeOperation: 'source-over',
    clearRect(x, y, w, h) {
      cleared = true;
      strokes.length = 0;
      void x; void y; void w; void h;
    },
    beginPath() {
      currentPath = [];
    },
    moveTo(x, y) {
      currentPath.push({ op: 'moveTo', x, y });
    },
    lineTo(x, y) {
      currentPath.push({ op: 'lineTo', x, y });
    },
    stroke() {
      strokes.push({
        strokeStyle: ctx.strokeStyle,
        lineWidth: ctx.lineWidth,
        globalCompositeOperation: ctx.globalCompositeOperation,
        lineCap: ctx.lineCap,
        lineJoin: ctx.lineJoin,
        path: [...currentPath],
      });
    },
    closePath() {},
    getStrokes: () => strokes,
    wasCleared: () => cleared,
  };
  return ctx;
}

test('LIVE_STROKE_INTERVAL_MS is 50ms', () => {
  assert.equal(LIVE_STROKE_INTERVAL_MS, 50);
});

test('renderCanvasStrokes renders committed strokes, remote live strokes, and local stroke with correct styles', () => {
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  const awarenessA = new Awareness(docA);
  const awarenessB = new Awareness(docB);

  try {
    // Local client B also has a liveStroke in awareness that must be skipped in remote pass
    awarenessB.setLocalStateField('liveStroke', {
      type: 'draw',
      color: '#00FF00',
      width: 2,
      points: [{ x: 1, y: 1 }, { x: 2, y: 2 }],
    });

    // Remote client A broadcasts a live draw stroke
    awarenessA.setLocalStateField('user', { id: '1', name: 'alice', color: '#EF4444' });
    awarenessA.setLocalStateField('cursor', { anchor: 0, head: 5 });
    awarenessA.setLocalStateField('liveStroke', {
      type: 'draw',
      color: '#3B82F6',
      width: 2,
      points: [{ x: 20, y: 30 }, { x: 40, y: 50 }],
    });

    const update = encodeAwarenessUpdate(awarenessA, [docA.clientID]);
    applyAwarenessUpdate(awarenessB, update, 'remote');

    const ctx = createMockCtx();
    const committed = [
      { type: 'draw', color: '#EF4444', width: 2, points: [{ x: 10, y: 10 }, { x: 15, y: 15 }] },
      { type: 'erase', color: '#EF4444', width: 20, points: [{ x: 50, y: 50 }, { x: 60, y: 60 }] },
      // Legacy persisted partial with _liveId must still render identically
      { type: 'highlight', color: 'rgba(255, 255, 0, 0.15)', width: 20, points: [{ x: 70, y: 70 }, { x: 80, y: 80 }], _liveId: 'live_old' },
    ];

    renderCanvasStrokes(ctx, {
      drawings: committed,
      showDrawings: true,
      awareness: awarenessB,
      isDrawing: true,
      currentPath: [{ x: 100, y: 100 }, { x: 120, y: 120 }],
      drawingMode: 'draw',
      drawColor: '#10B981',
      scrollLeft: 5,
      scrollTop: 10,
    });

    const strokes = ctx.getStrokes();
    // 3 committed + 1 remote live (local awareness skipped) + 1 local in-progress = 5
    assert.equal(strokes.length, 5);

    // Committed draw
    assert.equal(strokes[0].strokeStyle, '#EF4444');
    assert.equal(strokes[0].globalCompositeOperation, 'source-over');
    assert.deepEqual(strokes[0].path, [
      { op: 'moveTo', x: 5, y: 0 },
      { op: 'lineTo', x: 10, y: 5 },
    ]);

    // Committed erase keeps destination-out
    assert.equal(strokes[1].strokeStyle, '#000000');
    assert.equal(strokes[1].lineWidth, 20);
    assert.equal(strokes[1].globalCompositeOperation, 'destination-out');

    // Legacy _liveId committed highlight renders normally
    assert.equal(strokes[2].strokeStyle, 'rgba(255, 255, 0, 0.15)');
    assert.equal(strokes[2].globalCompositeOperation, 'source-over');

    // Remote live draw stroke (uses scroll offsets)
    assert.equal(strokes[3].strokeStyle, '#3B82F6');
    assert.equal(strokes[3].lineWidth, 2);
    assert.equal(strokes[3].globalCompositeOperation, 'source-over');
    assert.deepEqual(strokes[3].path, [
      { op: 'moveTo', x: 15, y: 20 },
      { op: 'lineTo', x: 35, y: 40 },
    ]);

    // Local in-progress stroke
    assert.equal(strokes[4].strokeStyle, '#10B981');
    assert.equal(strokes[4].globalCompositeOperation, 'source-over');
  } finally {
    awarenessA.destroy();
    awarenessB.destroy();
    docA.destroy();
    docB.destroy();
  }
});

test('remote live erase uses translucent source-over indicator instead of destination-out', () => {
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  const awarenessA = new Awareness(docA);
  const awarenessB = new Awareness(docB);

  try {
    awarenessA.setLocalStateField('liveStroke', {
      type: 'erase',
      color: '#EF4444',
      width: 20,
      points: [{ x: 10, y: 10 }, { x: 50, y: 50 }],
    });
    applyAwarenessUpdate(awarenessB, encodeAwarenessUpdate(awarenessA, [docA.clientID]), 'remote');

    const ctx = createMockCtx();
    renderCanvasStrokes(ctx, {
      drawings: [{ type: 'draw', color: '#EF4444', width: 2, points: [{ x: 10, y: 10 }, { x: 50, y: 50 }] }],
      showDrawings: true,
      awareness: awarenessB,
      isDrawing: false,
      currentPath: [],
      drawingMode: 'none',
      drawColor: '#EF4444',
    });

    const strokes = ctx.getStrokes();
    assert.equal(strokes.length, 2);
    assert.equal(strokes[0].strokeStyle, '#EF4444');
    assert.equal(strokes[1].strokeStyle, 'rgba(255, 255, 255, 0.35)');
    assert.equal(strokes[1].lineWidth, 20);
    assert.equal(strokes[1].globalCompositeOperation, 'source-over');
  } finally {
    awarenessA.destroy();
    awarenessB.destroy();
    docA.destroy();
    docB.destroy();
  }
});

test('remote live highlight uses same rgba yellow and showDrawings=false hides all strokes', () => {
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  const awarenessA = new Awareness(docA);
  const awarenessB = new Awareness(docB);

  try {
    awarenessA.setLocalStateField('liveStroke', {
      type: 'highlight',
      color: 'rgba(255, 255, 0, 0.15)',
      width: 20,
      points: [{ x: 10, y: 10 }, { x: 80, y: 10 }],
    });
    applyAwarenessUpdate(awarenessB, encodeAwarenessUpdate(awarenessA, [docA.clientID]), 'remote');

    const ctx = createMockCtx();
    renderCanvasStrokes(ctx, {
      drawings: [],
      showDrawings: true,
      awareness: awarenessB,
      isDrawing: false,
      currentPath: [],
      drawingMode: 'none',
      drawColor: '#EF4444',
    });
    assert.equal(ctx.getStrokes().length, 1);
    assert.equal(ctx.getStrokes()[0].strokeStyle, 'rgba(255, 255, 0, 0.15)');
    assert.equal(ctx.getStrokes()[0].lineWidth, 20);
    assert.equal(ctx.getStrokes()[0].globalCompositeOperation, 'source-over');

    renderCanvasStrokes(ctx, {
      drawings: [{ type: 'draw', color: '#EF4444', width: 2, points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] }],
      showDrawings: false,
      awareness: awarenessB,
      isDrawing: false,
      currentPath: [],
      drawingMode: 'none',
      drawColor: '#EF4444',
    });
    assert.equal(ctx.getStrokes().length, 0);
  } finally {
    awarenessA.destroy();
    awarenessB.destroy();
    docA.destroy();
    docB.destroy();
  }
});

test('setLocalStateField liveStroke preserves user and cursor awareness and creates zero YDoc tombstones', () => {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const ydrawings = doc.getArray('drawings');
  const undoManager = new Y.UndoManager(ydrawings);

  try {
    let ydocUpdates = 0;
    doc.on('update', () => { ydocUpdates += 1; });

    awareness.setLocalStateField('user', { id: '7', name: 'bob', color: '#10B981', colorLight: '#10B98133' });
    awareness.setLocalStateField('cursor', { anchor: 2, head: 6 });

    // Simulate 10 live ticks at 50ms: zero Y.Doc updates!
    const pts = [{ x: 0, y: 0 }];
    for (let i = 1; i <= 10; i++) {
      pts.push({ x: i * 10, y: i * 5 });
      awareness.setLocalStateField('liveStroke', {
        type: 'draw',
        color: '#EF4444',
        width: 2,
        points: [...pts],
      });
    }

    assert.equal(ydocUpdates, 0);
    assert.equal(ydrawings.length, 0);
    assert.deepEqual(awareness.getLocalState().user, { id: '7', name: 'bob', color: '#10B981', colorLight: '#10B98133' });
    assert.deepEqual(awareness.getLocalState().cursor, { anchor: 2, head: 6 });
    assert.equal(awareness.getLocalState().liveStroke.points.length, 11);

    // Mouse-up: clear liveStroke and commit once
    awareness.setLocalStateField('liveStroke', null);
    ydrawings.push([{ type: 'draw', color: '#EF4444', width: 2, points: pts }]);
    undoManager.stopCapturing();

    assert.equal(ydocUpdates, 1);
    assert.equal(ydrawings.length, 1);
    assert.equal(awareness.getLocalState().liveStroke, null);
    assert.deepEqual(awareness.getLocalState().user.name, 'bob');
    assert.deepEqual(awareness.getLocalState().cursor, { anchor: 2, head: 6 });

    // Undo removes the single finished stroke in one step; redo restores it
    undoManager.undo();
    assert.equal(ydrawings.length, 0);
    undoManager.redo();
    assert.equal(ydrawings.length, 1);
  } finally {
    undoManager.destroy();
    awareness.destroy();
    doc.destroy();
  }
});
