export const MIN_POINT_DISTANCE_PX = 2;
export const RDP_EPSILON_PX = 1.5;
export const MAX_STROKE_POINTS = 1000;
const MIN_SURVIVING_LENGTH_PX = 2;
const MAX_EXTRA_STROKE_CUT_RADIUS_PX = 4;

export function roundPoint(x, y) {
  return {
    x: Math.round(x) || 0,
    y: Math.round(y) || 0,
  };
}

/**
 * Append a rounded document-space point only if it is at least `minDist` pixels
 * away from the last recorded point.
 */
export function appendDecimatedPoint(points, x, y, minDist = MIN_POINT_DISTANCE_PX) {
  const rounded = roundPoint(x, y);
  if (points.length === 0) {
    points.push(rounded);
    return true;
  }
  const last = points[points.length - 1];
  const dx = rounded.x - last.x;
  const dy = rounded.y - last.y;
  if (dx * dx + dy * dy >= minDist * minDist) {
    points.push(rounded);
    return true;
  }
  return false;
}

/**
 * Ensure the exact final rounded point is present when ending a stroke,
 * even if it was closer than MIN_POINT_DISTANCE_PX to the last decimated point.
 */
export function finalizeDecimatedPoints(points, finalPoint) {
  if (!Array.isArray(points)) return [];
  if (!finalPoint) return points.slice();
  const rounded = roundPoint(finalPoint.x, finalPoint.y);
  if (points.length === 0) return [rounded];
  const last = points[points.length - 1];
  if (last.x !== rounded.x || last.y !== rounded.y) {
    return [...points, rounded];
  }
  return points.slice();
}

export function pointToSegmentDistanceSq(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const px = p.x - a.x;
    const py = p.y - a.y;
    return px * px + py * py;
  }
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  const px = p.x - projX;
  const py = p.y - projY;
  return px * px + py * py;
}

function cross(o, a, b) {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function onSegment(p, a, b) {
  return (
    p.x >= Math.min(a.x, b.x) &&
    p.x <= Math.max(a.x, b.x) &&
    p.y >= Math.min(a.y, b.y) &&
    p.y <= Math.max(a.y, b.y)
  );
}

export function segmentsIntersect(a1, a2, b1, b2) {
  const d1 = cross(b1, b2, a1);
  const d2 = cross(b1, b2, a2);
  const d3 = cross(a1, a2, b1);
  const d4 = cross(a1, a2, b2);

  if (
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  ) {
    return true;
  }
  if (d1 === 0 && onSegment(a1, b1, b2)) return true;
  if (d2 === 0 && onSegment(a2, b1, b2)) return true;
  if (d3 === 0 && onSegment(b1, a1, a2)) return true;
  if (d4 === 0 && onSegment(b2, a1, a2)) return true;
  return false;
}

export function segmentToSegmentDistanceSq(a1, a2, b1, b2) {
  if (segmentsIntersect(a1, a2, b1, b2)) return 0;
  return Math.min(
    pointToSegmentDistanceSq(a1, b1, b2),
    pointToSegmentDistanceSq(a2, b1, b2),
    pointToSegmentDistanceSq(b1, a1, a2),
    pointToSegmentDistanceSq(b2, a1, a2)
  );
}

/**
 * Iterative Ramer-Douglas-Peucker polyline simplification.
 * Preserves first and last points exactly and never simplifies a >=2-point path below 2 points.
 */
export function simplifyRDP(points, epsilon = RDP_EPSILON_PX) {
  if (!Array.isArray(points) || points.length <= 2) {
    return Array.isArray(points) ? points.slice() : [];
  }

  const n = points.length;
  const epsSq = epsilon * epsilon;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stack = [[0, n - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop();
    let maxDistSq = -1;
    let maxIdx = -1;
    const a = points[start];
    const b = points[end];

    for (let i = start + 1; i < end; i++) {
      const dSq = pointToSegmentDistanceSq(points[i], a, b);
      if (dSq > maxDistSq) {
        maxDistSq = dSq;
        maxIdx = i;
      }
    }

    if (maxDistSq > epsSq && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const result = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) result.push(points[i]);
  }
  return result;
}

function computePathBBox(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const { x, y } = points[i];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Check whether an erase stroke touches any existing final non-erase drawing,
 * accounting for stroke widths: segment distance <= (eraseWidth + drawingWidth) / 2.
 * Ignores legacy `_liveId` partials and prior `erase` strokes.
 */
export function eraseIntersectsDrawings(eraseStroke, existingDrawings) {
  if (!eraseStroke || !Array.isArray(eraseStroke.points) || eraseStroke.points.length < 2) {
    return false;
  }
  if (!Array.isArray(existingDrawings) || existingDrawings.length === 0) {
    return false;
  }

  const erasePts = eraseStroke.points;
  const eraseWidth = Number(eraseStroke.width) || 0;
  const eraseBox = computePathBBox(erasePts);

  for (let d = 0; d < existingDrawings.length; d++) {
    const drawing = existingDrawings[d];
    if (!drawing || drawing._liveId) continue;
    if (drawing.type === 'erase') continue;
    if (!Array.isArray(drawing.points) || drawing.points.length < 2) continue;

    const drawingPts = drawing.points;
    const drawingWidth = Number(drawing.width) || 0;
    const threshold = (eraseWidth + drawingWidth) / 2;
    const thresholdSq = threshold * threshold;

    const drawBox = computePathBBox(drawingPts);
    if (
      eraseBox.maxX + threshold < drawBox.minX ||
      eraseBox.minX - threshold > drawBox.maxX ||
      eraseBox.maxY + threshold < drawBox.minY ||
      eraseBox.minY - threshold > drawBox.maxY
    ) {
      continue;
    }

    for (let i = 0; i < erasePts.length - 1; i++) {
      const a1 = erasePts[i];
      const a2 = erasePts[i + 1];
      const segMinX = (a1.x < a2.x ? a1.x : a2.x) - threshold;
      const segMaxX = (a1.x > a2.x ? a1.x : a2.x) + threshold;
      const segMinY = (a1.y < a2.y ? a1.y : a2.y) - threshold;
      const segMaxY = (a1.y > a2.y ? a1.y : a2.y) + threshold;

      if (
        segMaxX < drawBox.minX ||
        segMinX > drawBox.maxX ||
        segMaxY < drawBox.minY ||
        segMinY > drawBox.maxY
      ) {
        continue;
      }

      for (let j = 0; j < drawingPts.length - 1; j++) {
        const b1 = drawingPts[j];
        const b2 = drawingPts[j + 1];
        if (
          segMaxX < (b1.x < b2.x ? b1.x : b2.x) ||
          segMinX > (b1.x > b2.x ? b1.x : b2.x) ||
          segMaxY < (b1.y < b2.y ? b1.y : b2.y) ||
          segMinY > (b1.y > b2.y ? b1.y : b2.y)
        ) {
          continue;
        }
        if (segmentToSegmentDistanceSq(a1, a2, b1, b2) <= thresholdSq) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Split a long point array into consecutive chunks of at most `maxPoints` points,
 * sharing each boundary point so canvas rendering has no gap.
 */
export function splitStrokePoints(points, maxPoints = MAX_STROKE_POINTS) {
  if (!Array.isArray(points) || points.length === 0) return [];
  if (points.length <= maxPoints) return [points];

  const chunks = [];
  const step = Math.max(1, maxPoints - 1);
  for (let start = 0; start < points.length - 1; start += step) {
    const end = Math.min(start + maxPoints, points.length);
    chunks.push(points.slice(start, end));
    if (end === points.length) break;
  }
  return chunks;
}

export function computeEraseCutRadius(eraseWidth, drawingWidth) {
  const ew = Number(eraseWidth) || 0;
  const dw = Number(drawingWidth) || 0;
  return ew / 2 + Math.min(dw / 2, MAX_EXTRA_STROKE_CUT_RADIUS_PX);
}

function segmentDiskInterval(a, vx, vy, center, rSq) {
  const fx = a.x - center.x;
  const fy = a.y - center.y;
  const aQ = vx * vx + vy * vy;
  const cQ = fx * fx + fy * fy - rSq;
  if (aQ === 0) {
    return cQ <= 0 ? [0, 1] : null;
  }
  const bQ = 2 * (fx * vx + fy * vy);
  const disc = bQ * bQ - 4 * aQ * cQ;
  if (disc < 0) return null;
  const sqrtDisc = Math.sqrt(disc);
  const lo = Math.max(0, (-bQ - sqrtDisc) / (2 * aQ));
  const hi = Math.min(1, (-bQ + sqrtDisc) / (2 * aQ));
  return lo <= hi ? [lo, hi] : null;
}

function clipLinearConstraint(tLo, tHi, p0, pv, minVal, maxVal) {
  if (Math.abs(pv) < 1e-12) {
    return p0 >= minVal && p0 <= maxVal ? [tLo, tHi] : null;
  }
  const r1 = (minVal - p0) / pv;
  const r2 = (maxVal - p0) / pv;
  const lo = Math.max(tLo, Math.min(r1, r2));
  const hi = Math.min(tHi, Math.max(r1, r2));
  return lo <= hi ? [lo, hi] : null;
}

function segmentRectInterval(a, vx, vy, c, d, radius) {
  const cdx = d.x - c.x;
  const cdy = d.y - c.y;
  const lenSq = cdx * cdx + cdy * cdy;
  if (lenSq === 0) return null;

  const len = Math.sqrt(lenSq);
  const ux = cdx / len;
  const uy = cdy / len;
  const nx = -uy;
  const ny = ux;

  const fx = a.x - c.x;
  const fy = a.y - c.y;
  const s0 = fx * ux + fy * uy;
  const sv = vx * ux + vy * uy;
  const h0 = fx * nx + fy * ny;
  const hv = vx * nx + vy * ny;

  const afterS = clipLinearConstraint(0, 1, s0, sv, 0, len);
  if (!afterS) return null;
  return clipLinearConstraint(afterS[0], afterS[1], h0, hv, -radius, radius);
}

/**
 * Exact parameter interval [tMin, tMax] in [0, 1] where segment a->b lies within
 * `radius` of segment c->d (convex capsule = Disk(c) U Disk(d) U Rect(c, d)).
 */
export function segmentCapsuleInterval(a, b, c, d, radius) {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const rSq = radius * radius;

  let tMin = Infinity;
  let tMax = -Infinity;

  const i1 = segmentDiskInterval(a, vx, vy, c, rSq);
  if (i1) {
    if (i1[0] < tMin) tMin = i1[0];
    if (i1[1] > tMax) tMax = i1[1];
  }
  const i2 = segmentDiskInterval(a, vx, vy, d, rSq);
  if (i2) {
    if (i2[0] < tMin) tMin = i2[0];
    if (i2[1] > tMax) tMax = i2[1];
  }
  const i3 = segmentRectInterval(a, vx, vy, c, d, radius);
  if (i3) {
    if (i3[0] < tMin) tMin = i3[0];
    if (i3[1] > tMax) tMax = i3[1];
  }

  return tMin <= tMax ? [tMin, tMax] : null;
}

function subtractIntervals(intervals) {
  if (intervals.length === 0) return [[0, 1]];
  intervals.sort((a, b) => a[0] - b[0]);

  const surviving = [];
  let cursor = 0;
  for (let i = 0; i < intervals.length; i++) {
    const [lo, hi] = intervals[i];
    if (lo > cursor) {
      surviving.push([cursor, lo]);
    }
    if (hi > cursor) {
      cursor = hi;
    }
    if (cursor >= 1) break;
  }
  if (cursor < 1) {
    surviving.push([cursor, 1]);
  }
  return surviving;
}

function polylineLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return total;
}

function pointsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].x !== b[i].x || a[i].y !== b[i].y) return false;
  }
  return true;
}

function pushUniquePoint(arr, pt) {
  if (arr.length === 0) {
    arr.push(pt);
    return;
  }
  const last = arr[arr.length - 1];
  if (last.x !== pt.x || last.y !== pt.y) {
    arr.push(pt);
  }
}

/**
 * Geometrically subtract an erase stroke's swept capsules from a single non-erase stroke.
 * Returns:
 *   - null if the stroke was untouched (do not modify in Y.Array)
 *   - [] if the stroke was completely erased (delete from Y.Array)
 *   - Array<stroke> (1+ surviving sub-strokes) if partially erased (replace in Y.Array)
 */
export function subtractEraseFromStroke(drawing, eraseStroke, {
  maxPoints = MAX_STROKE_POINTS,
} = {}) {
  if (!drawing || drawing._liveId || drawing.type === 'erase') return null;
  if (!Array.isArray(drawing.points) || drawing.points.length < 2) return null;
  if (!eraseStroke || !Array.isArray(eraseStroke.points) || eraseStroke.points.length < 2) return null;

  const drawPts = drawing.points;
  const erasePts = eraseStroke.points;
  const radius = computeEraseCutRadius(eraseStroke.width, drawing.width);

  const eraseBox = computePathBBox(erasePts);
  const drawBox = computePathBBox(drawPts);
  if (
    eraseBox.maxX + radius < drawBox.minX ||
    eraseBox.minX - radius > drawBox.maxX ||
    eraseBox.maxY + radius < drawBox.minY ||
    eraseBox.minY - radius > drawBox.maxY
  ) {
    return null;
  }

  // Precompute per-eraser-segment bboxes so inner loop skips distant segments cheaply
  const eraseSegs = [];
  for (let j = 0; j < erasePts.length - 1; j++) {
    const c = erasePts[j];
    const d = erasePts[j + 1];
    const minX = (c.x < d.x ? c.x : d.x) - radius;
    const maxX = (c.x > d.x ? c.x : d.x) + radius;
    const minY = (c.y < d.y ? c.y : d.y) - radius;
    const maxY = (c.y > d.y ? c.y : d.y) + radius;
    if (maxX < drawBox.minX || minX > drawBox.maxX || maxY < drawBox.minY || minY > drawBox.maxY) {
      continue;
    }
    eraseSegs.push({ c, d, minX, maxX, minY, maxY });
  }
  if (eraseSegs.length === 0) return null;

  let touched = false;
  const pieces = [];
  let current = [];

  const flushCurrent = () => {
    if (current.length >= 2 && polylineLength(current) >= MIN_SURVIVING_LENGTH_PX) {
      pieces.push(current);
    }
    current = [];
  };

  for (let i = 0; i < drawPts.length - 1; i++) {
    const a = drawPts[i];
    const b = drawPts[i + 1];
    const segMinX = a.x < b.x ? a.x : b.x;
    const segMaxX = a.x > b.x ? a.x : b.x;
    const segMinY = a.y < b.y ? a.y : b.y;
    const segMaxY = a.y > b.y ? a.y : b.y;

    const erasedIntervals = [];
    for (let j = 0; j < eraseSegs.length; j++) {
      const es = eraseSegs[j];
      if (segMaxX < es.minX || segMinX > es.maxX || segMaxY < es.minY || segMinY > es.maxY) {
        continue;
      }
      const interval = segmentCapsuleInterval(a, b, es.c, es.d, radius);
      if (interval) {
        erasedIntervals.push(interval);
      }
    }

    if (erasedIntervals.length === 0) {
      pushUniquePoint(current, a);
      pushUniquePoint(current, b);
      continue;
    }

    touched = true;
    const surviving = subtractIntervals(erasedIntervals);
    if (surviving.length === 0) {
      flushCurrent();
      continue;
    }

    for (let k = 0; k < surviving.length; k++) {
      const [u, v] = surviving[k];
      if (u > 0) {
        flushCurrent();
      }
      const pStart = u === 0 ? a : roundPoint(a.x + u * (b.x - a.x), a.y + u * (b.y - a.y));
      const pEnd = v === 1 ? b : roundPoint(a.x + v * (b.x - a.x), a.y + v * (b.y - a.y));
      pushUniquePoint(current, pStart);
      pushUniquePoint(current, pEnd);
      if (v < 1) {
        flushCurrent();
      }
    }
  }
  flushCurrent();

  if (!touched) return null;

  // If rounding left the stroke identical to the original, treat as untouched
  if (pieces.length === 1 && pointsEqual(pieces[0], drawPts)) {
    return null;
  }

  const out = [];
  for (let p = 0; p < pieces.length; p++) {
    const chunks = splitStrokePoints(pieces[p], maxPoints);
    for (let c = 0; c < chunks.length; c++) {
      out.push({
        type: drawing.type,
        color: drawing.color,
        width: drawing.width,
        points: chunks[c],
      });
    }
  }
  return out;
}

/**
 * Compute minimal Y.Array mutations for applying an erase stroke by cutting/deleting
 * touched non-erase strokes instead of appending an erase path.
 * Returns an array of `{ index, replacements }` sorted descending by `index`,
 * safe to apply directly inside one `ydoc.transact` without index shifting.
 * Also drops leading orphaned legacy `erase` strokes when no non-erase stroke precedes them.
 */
export function computeEraseMutations(eraseStroke, existingDrawings, {
  epsilon = RDP_EPSILON_PX,
  maxPoints = MAX_STROKE_POINTS,
} = {}) {
  if (!eraseStroke || !Array.isArray(eraseStroke.points) || eraseStroke.points.length < 2) {
    return [];
  }
  if (!Array.isArray(existingDrawings) || existingDrawings.length === 0) {
    return [];
  }

  const simplifiedPts = simplifyRDP(eraseStroke.points, epsilon);
  if (simplifiedPts.length < 2) return [];
  const simplifiedErase = { ...eraseStroke, points: simplifiedPts };

  const mutationByIndex = new Map();
  let anyChanged = false;

  for (let i = 0; i < existingDrawings.length; i++) {
    const res = subtractEraseFromStroke(existingDrawings[i], simplifiedErase, { maxPoints });
    if (res !== null) {
      mutationByIndex.set(i, res);
      anyChanged = true;
    }
  }

  if (!anyChanged) return [];

  // Clean up any leading legacy `type === 'erase'` strokes that now have zero ink before them
  for (let i = 0; i < existingDrawings.length; i++) {
    const item = existingDrawings[i];
    if (mutationByIndex.has(i)) {
      if (mutationByIndex.get(i).length > 0) break;
      continue;
    }
    if (!item || item._liveId) continue;
    if (item.type === 'erase') {
      mutationByIndex.set(i, []);
    } else {
      break;
    }
  }

  return Array.from(mutationByIndex.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([index, replacements]) => ({ index, replacements }));
}

/**
 * Full commit pipeline run on mouse-up for draw, highlight, and erase strokes:
 * 1. Simplify with iterative RDP (1.5px)
 * 2. Discard strokes with < 2 points
 * 3. For erase strokes, discard if the simplified path does not touch any existing non-erase drawing
 * 4. Split strokes exceeding MAX_STROKE_POINTS into boundary-sharing chunks
 */
export function prepareStrokeForCommit(stroke, existingDrawings, {
  epsilon = RDP_EPSILON_PX,
  maxPoints = MAX_STROKE_POINTS,
} = {}) {
  if (!stroke || !Array.isArray(stroke.points) || stroke.points.length < 2) {
    return [];
  }

  const simplified = simplifyRDP(stroke.points, epsilon);
  if (simplified.length < 2) {
    return [];
  }

  if (stroke.type === 'erase') {
    const candidate = { ...stroke, points: simplified };
    if (!eraseIntersectsDrawings(candidate, existingDrawings)) {
      return [];
    }
  }

  const chunks = splitStrokePoints(simplified, maxPoints);
  return chunks.map((points) => ({
    type: stroke.type,
    color: stroke.color,
    width: stroke.width,
    points,
  }));
}
