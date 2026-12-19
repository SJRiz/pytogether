export const MIN_POINT_DISTANCE_PX = 2;
export const RDP_EPSILON_PX = 1.5;
export const MAX_STROKE_POINTS = 1000;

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
