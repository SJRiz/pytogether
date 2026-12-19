import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import {
  MIN_POINT_DISTANCE_PX,
  RDP_EPSILON_PX,
  MAX_STROKE_POINTS,
  roundPoint,
  appendDecimatedPoint,
  finalizeDecimatedPoints,
  pointToSegmentDistanceSq,
  segmentToSegmentDistanceSq,
  simplifyRDP,
  eraseIntersectsDrawings,
  splitStrokePoints,
  prepareStrokeForCommit,
  segmentCapsuleInterval,
  subtractEraseFromStroke,
  computeEraseMutations,
} from './strokeOptimization.js';

test('constants match expected thresholds', () => {
  assert.equal(MIN_POINT_DISTANCE_PX, 2);
  assert.equal(RDP_EPSILON_PX, 1.5);
  assert.equal(MAX_STROKE_POINTS, 1000);
});

test('erase over empty canvas produces zero commits, zero YDoc updates, and zero undo entries', () => {
  const doc = new Y.Doc();
  const ydrawings = doc.getArray('drawings');
  const undoManager = new Y.UndoManager(ydrawings);
  let updates = 0;
  doc.on('update', () => { updates += 1; });

  try {
    const eraseStroke = {
      type: 'erase',
      color: '#EF4444',
      width: 20,
      points: [{ x: 10, y: 10 }, { x: 200, y: 10 }],
    };
    const paths = prepareStrokeForCommit(eraseStroke, ydrawings.toArray());
    assert.deepEqual(paths, []);
    assert.equal(ydrawings.length, 0);
    assert.equal(updates, 0);
    assert.equal(undoManager.undoStack.length, 0);
  } finally {
    undoManager.destroy();
    doc.destroy();
  }
});

test('erase whose bbox overlaps a diagonal drawing bbox without touching segments is discarded', () => {
  // Long diagonal line from (0, 0) to (200, 200): bbox is [0..200, 0..200]
  const diagonalDrawing = {
    type: 'draw',
    color: '#EF4444',
    width: 2,
    points: [{ x: 0, y: 0 }, { x: 200, y: 200 }],
  };

  // Erase sweeps across the top-right corner of the diagonal's bbox: (160, 0) -> (200, 40)
  // Closest distance to y=x is 160 / sqrt(2) ~= 113px >> 11px threshold
  const cornerErase = {
    type: 'erase',
    color: '#EF4444',
    width: 20,
    points: [{ x: 160, y: 0 }, { x: 200, y: 40 }],
  };

  assert.equal(eraseIntersectsDrawings(cornerErase, [diagonalDrawing]), false);
  assert.deepEqual(prepareStrokeForCommit(cornerErase, [diagonalDrawing]), []);
});

test('erase crossing or grazing existing ink within half-widths is kept, and just outside is discarded', () => {
  const drawStroke = {
    type: 'draw',
    color: '#EF4444',
    width: 2,
    points: [{ x: 50, y: 100 }, { x: 150, y: 100 }],
  };
  const highlightStroke = {
    type: 'highlight',
    color: 'rgba(255, 255, 0, 0.15)',
    width: 20,
    points: [{ x: 50, y: 300 }, { x: 150, y: 300 }],
  };

  // Direct crossing of draw stroke
  assert.equal(eraseIntersectsDrawings({
    type: 'erase', color: '#000', width: 20,
    points: [{ x: 100, y: 80 }, { x: 100, y: 120 }],
  }, [drawStroke]), true);

  // Grazing draw stroke at exact half-width sum: (20 + 2) / 2 = 11px
  assert.equal(eraseIntersectsDrawings({
    type: 'erase', color: '#000', width: 20,
    points: [{ x: 60, y: 111 }, { x: 140, y: 111 }],
  }, [drawStroke]), true);

  // Just outside half-width sum: 12px > 11px -> discarded
  assert.equal(eraseIntersectsDrawings({
    type: 'erase', color: '#000', width: 20,
    points: [{ x: 60, y: 112 }, { x: 140, y: 112 }],
  }, [drawStroke]), false);

  // Grazing highlight stroke at exact half-width sum: (20 + 20) / 2 = 20px
  assert.equal(eraseIntersectsDrawings({
    type: 'erase', color: '#000', width: 20,
    points: [{ x: 60, y: 320 }, { x: 140, y: 320 }],
  }, [highlightStroke]), true);

  // Just outside highlight half-width sum: 21px > 20px -> discarded
  assert.equal(eraseIntersectsDrawings({
    type: 'erase', color: '#000', width: 20,
    points: [{ x: 60, y: 321 }, { x: 140, y: 321 }],
  }, [highlightStroke]), false);

  // Respects widths stored on path objects (not hardcoded per type)
  const customWidthStroke = {
    type: 'draw',
    color: '#000',
    width: 6,
    points: [{ x: 0, y: 0 }, { x: 100, y: 0 }],
  };
  assert.equal(eraseIntersectsDrawings({
    type: 'erase', color: '#000', width: 10,
    points: [{ x: 20, y: 8 }, { x: 80, y: 8 }], // (10 + 6) / 2 = 8 -> touching
  }, [customWidthStroke]), true);
  assert.equal(eraseIntersectsDrawings({
    type: 'erase', color: '#000', width: 10,
    points: [{ x: 20, y: 9 }, { x: 80, y: 9 }], // 9 > 8 -> miss
  }, [customWidthStroke]), false);
});

test('erase over only prior erase strokes or legacy _liveId partials is discarded', () => {
  const existing = [
    { type: 'erase', color: '#EF4444', width: 20, points: [{ x: 10, y: 10 }, { x: 200, y: 10 }] },
    { type: 'draw', color: '#EF4444', width: 2, points: [{ x: 10, y: 10 }, { x: 200, y: 10 }], _liveId: 'live_old' },
  ];
  const erase = {
    type: 'erase',
    color: '#EF4444',
    width: 20,
    points: [{ x: 50, y: 0 }, { x: 50, y: 20 }],
  };

  assert.equal(eraseIntersectsDrawings(erase, existing), false);
  assert.deepEqual(prepareStrokeForCommit(erase, existing), []);
});

test('decimation collapses dense points, rounds to integers, and always preserves final endpoint', () => {
  const recorded = [];
  // Dense horizontal line: 0.4px steps from 10.2 to 30.7 (52 raw points)
  let lastRaw = null;
  for (let i = 0; i <= 51; i++) {
    const x = 10.2 + i * 0.4;
    const y = 25.3;
    lastRaw = roundPoint(x, y);
    appendDecimatedPoint(recorded, x, y);
  }
  const finalized = finalizeDecimatedPoints(recorded, lastRaw);

  assert.ok(finalized.length < 15, `expected sparse points, got ${finalized.length}`);
  assert.deepEqual(finalized[0], { x: 10, y: 25 });
  assert.deepEqual(finalized[finalized.length - 1], { x: 31, y: 25 });

  for (const pt of finalized) {
    assert.equal(Number.isInteger(pt.x), true);
    assert.equal(Number.isInteger(pt.y), true);
    assert.equal(Object.is(pt.x, -0), false);
    assert.equal(Object.is(pt.y, -0), false);
  }

  // Sub-2px drag still keeps exact final endpoint on stopDrawing
  const shortDrag = [];
  appendDecimatedPoint(shortDrag, 10, 10);
  appendDecimatedPoint(shortDrag, 11, 10); // dist 1 < 2 -> skipped during draw
  assert.equal(shortDrag.length, 1);
  const shortFinal = finalizeDecimatedPoints(shortDrag, { x: 11, y: 10 });
  assert.deepEqual(shortFinal, [{ x: 10, y: 10 }, { x: 11, y: 10 }]);
});

test('iterative RDP collapses straight lines, preserves curves within epsilon, handles closed loops and 5000 points', () => {
  // 1. Straight line -> 2 points (exact endpoints)
  const straight = Array.from({ length: 200 }, (_, i) => ({ x: i * 2, y: 50 }));
  const straightSimp = simplifyRDP(straight, RDP_EPSILON_PX);
  assert.deepEqual(straightSimp, [{ x: 0, y: 50 }, { x: 398, y: 50 }]);

  // 2. Smooth curve -> every original point stays within epsilon of the simplified polyline
  const curve = Array.from({ length: 300 }, (_, i) => ({
    x: i * 2,
    y: Math.round(100 + 40 * Math.sin(i * 0.08)),
  }));
  const curveSimp = simplifyRDP(curve, RDP_EPSILON_PX);
  assert.ok(curveSimp.length > 10 && curveSimp.length < curve.length / 3);
  assert.deepEqual(curveSimp[0], curve[0]);
  assert.deepEqual(curveSimp[curveSimp.length - 1], curve[curve.length - 1]);

  // Verify max Hausdorff deviation from original points to simplified segments <= epsilon
  for (const p of curve) {
    let minDistSq = Infinity;
    for (let j = 0; j < curveSimp.length - 1; j++) {
      const dSq = pointToSegmentDistanceSq(p, curveSimp[j], curveSimp[j + 1]);
      if (dSq < minDistSq) minDistSq = dSq;
    }
    assert.ok(Math.sqrt(minDistSq) <= RDP_EPSILON_PX + 1e-9);
  }

  // 3. Closed loop (first point == last point) does not collapse to 2 points
  const circle = Array.from({ length: 101 }, (_, i) => {
    const theta = (i / 100) * Math.PI * 2;
    return roundPoint(100 + 50 * Math.cos(theta), 100 + 50 * Math.sin(theta));
  });
  const circleSimp = simplifyRDP(circle, RDP_EPSILON_PX);
  assert.ok(circleSimp.length >= 12, `closed loop collapsed unexpectedly: ${circleSimp.length}`);
  assert.deepEqual(circleSimp[0], circle[0]);
  assert.deepEqual(circleSimp[circleSimp.length - 1], circle[circle.length - 1]);

  // 4. 5,000-point path simplifies iteratively with zero stack overflow
  const huge = Array.from({ length: 5000 }, (_, i) => ({
    x: i * 3,
    y: Math.round(200 + 50 * Math.sin(i * 0.25)),
  }));
  const hugeSimp = simplifyRDP(huge, RDP_EPSILON_PX);
  assert.ok(hugeSimp.length >= 2 && hugeSimp.length < huge.length);
  assert.deepEqual(hugeSimp[0], huge[0]);
  assert.deepEqual(hugeSimp[hugeSimp.length - 1], huge[huge.length - 1]);

  // 5. Segment distance helper sanity check
  assert.equal(segmentToSegmentDistanceSq({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 10, y: 0 }), 0);
  assert.equal(segmentToSegmentDistanceSq({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 5 }, { x: 10, y: 5 }), 25);
});

test('strokes exceeding 1,000 simplified points split with shared boundary points and undo as one unit', () => {
  // Sawtooth zigzag with 2,500 corners far larger than epsilon=1.5px so none simplify away
  const zigzag = Array.from({ length: 2500 }, (_, i) => ({
    x: i * 4,
    y: i % 2 === 0 ? 0 : 40,
  }));

  const paths = prepareStrokeForCommit({
    type: 'draw',
    color: '#EF4444',
    width: 2,
    points: zigzag,
  }, []);

  assert.equal(paths.length, 3);
  assert.equal(paths[0].points.length, 1000);
  assert.equal(paths[1].points.length, 1000);
  assert.equal(paths[2].points.length, 502);

  // Shared boundary points guarantee zero rendering gap
  assert.deepEqual(paths[0].points[paths[0].points.length - 1], paths[1].points[0]);
  assert.deepEqual(paths[1].points[paths[1].points.length - 1], paths[2].points[0]);
  assert.deepEqual(paths[0].points[0], zigzag[0]);
  assert.deepEqual(paths[2].points[paths[2].points.length - 1], zigzag[zigzag.length - 1]);

  // Exact boundary length=1001 splits into [1000, 2]
  const exactSplit = splitStrokePoints(zigzag.slice(0, 1001), MAX_STROKE_POINTS);
  assert.equal(exactSplit.length, 2);
  assert.equal(exactSplit[0].length, 1000);
  assert.equal(exactSplit[1].length, 2);
  assert.deepEqual(exactSplit[0][999], exactSplit[1][0]);

  // Pushing all chunks in one ydrawings.push(paths) transaction undoes & redoes as ONE unit
  const doc = new Y.Doc();
  const ydrawings = doc.getArray('drawings');
  const undoManager = new Y.UndoManager(ydrawings);
  try {
    ydrawings.push(paths);
    undoManager.stopCapturing();
    assert.equal(ydrawings.length, 3);

    undoManager.undo();
    assert.equal(ydrawings.length, 0);

    undoManager.redo();
    assert.equal(ydrawings.length, 3);
  } finally {
    undoManager.destroy();
    doc.destroy();
  }
});

test('normal draw, highlight, and single-click dot preserve expected commit/undo behaviour', () => {
  const doc = new Y.Doc();
  const ydrawings = doc.getArray('drawings');
  const undoManager = new Y.UndoManager(ydrawings);

  try {
    // 1-point click/dot is discarded (matches redrawAll skipping <2 points)
    assert.deepEqual(prepareStrokeForCommit({
      type: 'draw', color: '#EF4444', width: 2, points: [{ x: 10, y: 10 }],
    }, []), []);

    const drawPaths = prepareStrokeForCommit({
      type: 'draw',
      color: '#EF4444',
      width: 2,
      points: [{ x: 10, y: 10 }, { x: 20, y: 10 }, { x: 30, y: 10 }],
    }, []);
    assert.deepEqual(drawPaths, [{
      type: 'draw',
      color: '#EF4444',
      width: 2,
      points: [{ x: 10, y: 10 }, { x: 30, y: 10 }],
    }]);

    ydrawings.push(drawPaths);
    undoManager.stopCapturing();

    const hlPaths = prepareStrokeForCommit({
      type: 'highlight',
      color: 'rgba(255, 255, 0, 0.15)',
      width: 20,
      points: [{ x: 10, y: 50 }, { x: 100, y: 50 }],
    }, ydrawings.toArray());
    assert.equal(hlPaths.length, 1);
    ydrawings.push(hlPaths);
    undoManager.stopCapturing();

    // Kept erase crossing the draw stroke commits and undoes in one step
    const erasePaths = prepareStrokeForCommit({
      type: 'erase',
      color: '#EF4444',
      width: 20,
      points: [{ x: 20, y: 0 }, { x: 20, y: 10 }, { x: 20, y: 20 }],
    }, ydrawings.toArray());
    assert.equal(erasePaths.length, 1);
    assert.equal(erasePaths[0].points.length, 2);
    ydrawings.push(erasePaths);
    undoManager.stopCapturing();
    assert.equal(ydrawings.length, 3);

    undoManager.undo();
    assert.equal(ydrawings.length, 2);
    undoManager.redo();
    assert.equal(ydrawings.length, 3);
  } finally {
    undoManager.destroy();
    doc.destroy();
  }
});

test('segment-splitting eraser splits 2-point RDP line cleanly and deletes fully covered strokes', () => {
  // 2-point horizontal line (0, 100) -> (200, 100), width 2
  const line = { type: 'draw', color: '#EF4444', width: 2, points: [{ x: 0, y: 100 }, { x: 200, y: 100 }] };

  // 1. Vertical erase right across middle (100, 50) -> (100, 150), width 20 (cut radius = 11)
  const cutMid = subtractEraseFromStroke(line, {
    type: 'erase', color: '#000', width: 20, points: [{ x: 100, y: 50 }, { x: 100, y: 150 }],
  });
  assert.equal(cutMid.length, 2);
  assert.deepEqual(cutMid[0].points, [{ x: 0, y: 100 }, { x: 89, y: 100 }]);
  assert.deepEqual(cutMid[1].points, [{ x: 111, y: 100 }, { x: 200, y: 100 }]);
  assert.equal(cutMid[0].type, 'draw');
  assert.equal(cutMid[0].color, '#EF4444');
  assert.equal(cutMid[0].width, 2);

  // 2. Re-erasing through the exact same already-erased gap (100, 50)->(100, 150) touches nothing -> 0 mutations!
  const repeatMutations = computeEraseMutations(
    { type: 'erase', color: '#000', width: 20, points: [{ x: 100, y: 50 }, { x: 100, y: 150 }] },
    cutMid
  );
  assert.deepEqual(repeatMutations, []);

  // 3. Full horizontal erase covering the entire stroke -> returns [] (delete completely)
  const cutAll = subtractEraseFromStroke(line, {
    type: 'erase', color: '#000', width: 20, points: [{ x: 0, y: 100 }, { x: 200, y: 100 }],
  });
  assert.deepEqual(cutAll, []);

  // 4. Erase that misses the stroke -> returns null (untouched)
  const miss = subtractEraseFromStroke(line, {
    type: 'erase', color: '#000', width: 20, points: [{ x: 0, y: 120 }, { x: 200, y: 120 }],
  });
  assert.equal(miss, null);

  // 5. segmentCapsuleInterval sanity check
  const interval = segmentCapsuleInterval({ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 50, y: -10 }, { x: 50, y: 10 }, 10);
  assert.ok(interval && Math.abs(interval[0] - 0.4) < 1e-6 && Math.abs(interval[1] - 0.6) < 1e-6);
});

test('computeEraseMutations shrinks YDoc storage, cleans up orphaned legacy erases, and undoes in one step', () => {
  const clientDoc = new Y.Doc();
  const ydrawings = clientDoc.getArray('drawings');
  const undoManager = new Y.UndoManager(ydrawings);

  try {
    // Seed 20 curved strokes + 1 legacy erase stroke
    for (let s = 0; s < 20; s++) {
      const pts = Array.from({ length: 40 }, (_, i) => ({ x: i * 5, y: 50 + s * 10 + (i % 2) * 4 }));
      ydrawings.push([{ type: 'draw', color: '#EF4444', width: 2, points: pts }]);
      undoManager.stopCapturing();
    }
    ydrawings.push([{ type: 'erase', color: '#000', width: 20, points: [{ x: 10, y: 10 }, { x: 20, y: 10 }] }]);
    undoManager.stopCapturing();

    const measureServerBytes = () => {
      const srv = new Y.Doc();
      Y.applyUpdate(srv, Y.encodeStateAsUpdate(clientDoc));
      const len = Y.encodeStateAsUpdate(srv).byteLength;
      srv.destroy();
      return len;
    };

    const bytesBefore = measureServerBytes();
    assert.ok(bytesBefore > 10000, `expected >10KB before erase, got ${bytesBefore}`);

    // Big scrubbing erase sweeping over all 20 strokes
    const scrubPoints = [];
    for (let y = 45; y <= 255; y += 15) {
      scrubPoints.push({ x: 0, y }, { x: 200, y });
    }
    const mutations = computeEraseMutations(
      { type: 'erase', color: '#000', width: 20, points: scrubPoints },
      ydrawings.toArray()
    );
    assert.ok(mutations.length >= 20);

    clientDoc.transact(() => {
      for (const { index, replacements } of mutations) {
        ydrawings.delete(index, 1);
        if (replacements.length > 0) ydrawings.insert(index, replacements);
      }
    });
    undoManager.stopCapturing();

    // All 20 strokes + orphaned legacy erase gone, zero new erase paths stored, server bytes collapsed!
    assert.equal(ydrawings.length, 0);
    assert.equal(ydrawings.toArray().some((d) => d.type === 'erase'), false);
    const bytesAfter = measureServerBytes();
    assert.ok(bytesAfter < 100, `expected server bytes <100 after full erase, got ${bytesAfter}`);

    // Undo restores all strokes in ONE step; redo erases them all again in ONE step!
    undoManager.undo();
    assert.equal(ydrawings.length, 21);
    undoManager.redo();
    assert.equal(ydrawings.length, 0);
  } finally {
    undoManager.destroy();
    clientDoc.destroy();
  }
});
