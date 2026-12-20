import { useState, useRef, useEffect, useCallback } from "react";
import * as Y from 'yjs';
import {
  roundPoint,
  appendDecimatedPoint,
  finalizeDecimatedPoints,
  computeEraseMutations,
  prepareStrokeForCommit,
} from "../utils/strokeOptimization.js";

export const LIVE_STROKE_INTERVAL_MS = 50;
const HIGHLIGHT_COLOR = 'rgba(255, 255, 0, 0.15)';
const REMOTE_ERASE_INDICATOR_COLOR = 'rgba(255, 255, 255, 0.35)';

function traceStrokePath(ctx, points, scrollLeft, scrollTop) {
  ctx.beginPath();
  const first = points[0];
  ctx.moveTo(first.x - scrollLeft, first.y - scrollTop);

  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    ctx.lineTo(p.x - scrollLeft, p.y - scrollTop);
  }
}

export function renderCanvasStrokes(ctx, {
  drawings,
  showDrawings,
  awareness,
  isDrawing,
  currentPath,
  drawingMode,
  drawColor,
  scrollLeft = 0,
  scrollTop = 0,
}) {
  if (!ctx) return;

  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);

  if (!showDrawings) return;

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Committed strokes from Y.Doc
  drawings.forEach(path => {
    if (!path || !Array.isArray(path.points) || path.points.length < 2) return;

    traceStrokePath(ctx, path.points, scrollLeft, scrollTop);
    ctx.strokeStyle = path.type === 'erase' ? '#000000' : path.color;
    ctx.lineWidth = path.width;
    ctx.globalCompositeOperation = path.type === 'erase' ? 'destination-out' : 'source-over';
    ctx.stroke();
    ctx.closePath();
  });

  // Reset composite so previews draw normally
  ctx.globalCompositeOperation = 'source-over';

  // Remote in-progress strokes from awareness
  if (awareness) {
    awareness.getStates().forEach((state, clientID) => {
      if (clientID === awareness.clientID) return;
      const stroke = state?.liveStroke;
      if (!stroke || !Array.isArray(stroke.points) || stroke.points.length < 2) return;

      traceStrokePath(ctx, stroke.points, scrollLeft, scrollTop);
      if (stroke.type === 'erase') {
        ctx.strokeStyle = REMOTE_ERASE_INDICATOR_COLOR;
        ctx.lineWidth = 20;
      } else if (stroke.type === 'highlight') {
        ctx.strokeStyle = HIGHLIGHT_COLOR;
        ctx.lineWidth = stroke.width || 20;
      } else {
        ctx.strokeStyle = stroke.color;
        ctx.lineWidth = stroke.width || 2;
      }
      ctx.globalCompositeOperation = 'source-over';
      ctx.stroke();
      ctx.closePath();
    });
  }

  // Local in-progress stroke so it doesn't disappear during redraws
  if (isDrawing && currentPath.length >= 2) {
    // For eraser, only show a short trailing indicator (last 30 points)
    const points = drawingMode === 'erase'
      ? currentPath.slice(-30)
      : currentPath;

    if (points.length >= 2) {
      traceStrokePath(ctx, points, scrollLeft, scrollTop);
      ctx.lineWidth = drawingMode === 'erase' ? 20 : drawingMode === 'highlight' ? 20 : 2;
      if (drawingMode === 'erase') ctx.strokeStyle = '#000000';
      else if (drawingMode === 'highlight') ctx.strokeStyle = HIGHLIGHT_COLOR;
      else ctx.strokeStyle = drawColor;
      ctx.globalCompositeOperation = 'source-over';
      ctx.stroke();
      ctx.closePath();
    }
  }
}

export function useSharedCanvas(ydocRef, awarenessRef, isConnected, isSynced, docRevision = 0) {
  const [drawingMode, setDrawingMode] = useState('none');
  const [drawColor, setDrawColor] = useState('#EF4444');
  const [showDrawings, setShowDrawings] = useState(true);
  const [drawings, setDrawings] = useState([]);

  const canvasRef = useRef(null);
  const containerRef = useRef(null);
  const ctxRef = useRef(null);
  const scrollerRef = useRef(null);

  const ydrawingsRef = useRef(null);
  const drawingUndoManagerRef = useRef(null);
  const isDrawingRef = useRef(false);
  const currentPathRef = useRef([]);
  const lastRawDocPointRef = useRef(null);
  const lastDrawPointRef = useRef(null);
  const flushIntervalRef = useRef(null);

  const clearLiveStroke = useCallback(() => {
    if (flushIntervalRef.current) {
      clearInterval(flushIntervalRef.current);
      flushIntervalRef.current = null;
    }
    const awareness = awarenessRef?.current;
    if (awareness?.getLocalState()?.liveStroke != null) {
      awareness.setLocalStateField('liveStroke', null);
    }
  }, [awarenessRef]);

  // Initialize Y.js drawings (kept alive across transient socket disconnects)
  useEffect(() => {
    if (!ydocRef.current || !isSynced) return;

    const ydrawings = ydocRef.current.getArray('drawings');
    ydrawingsRef.current = ydrawings;

    drawingUndoManagerRef.current = new Y.UndoManager(ydrawings);

    const observer = () => setDrawings(ydrawings.toArray());
    ydrawings.observe(observer);
    observer(); // Initial sync

    return () => {
      ydrawings.unobserve(observer);
      if (drawingUndoManagerRef.current) {
        drawingUndoManagerRef.current.destroy();
        drawingUndoManagerRef.current = null;
      }
    };
  }, [ydocRef, isSynced, docRevision]);

  // Redraw logic
  const redrawAll = useCallback(() => {
    const scroller = scrollerRef.current;
    renderCanvasStrokes(ctxRef.current, {
      drawings,
      showDrawings,
      awareness: awarenessRef?.current || null,
      isDrawing: isDrawingRef.current,
      currentPath: currentPathRef.current,
      drawingMode,
      drawColor,
      scrollLeft: scroller ? scroller.scrollLeft : 0,
      scrollTop: scroller ? scroller.scrollTop : 0,
    });
  }, [drawings, showDrawings, drawingMode, drawColor, awarenessRef]);

  const redrawAllRef = useRef(redrawAll);
  redrawAllRef.current = redrawAll;

  // Listen for remote live strokes (ref avoids stale redrawAll closures)
  useEffect(() => {
    const awareness = awarenessRef?.current;
    if (!awareness || !isSynced) return;

    const handleAwarenessChange = (_changes, origin) => {
      if (origin === 'local') return;
      redrawAllRef.current();
    };

    awareness.on('change', handleAwarenessChange);
    redrawAllRef.current();

    return () => {
      awareness.off('change', handleAwarenessChange);
      if (isDrawingRef.current) {
        isDrawingRef.current = false;
        currentPathRef.current = [];
        lastRawDocPointRef.current = null;
        lastDrawPointRef.current = null;
        if (flushIntervalRef.current) {
          clearInterval(flushIntervalRef.current);
          flushIntervalRef.current = null;
        }
      }
    };
  }, [awarenessRef, isSynced, docRevision]);

  // Cancel in-progress stroke if drawing mode changes or drawings are hidden
  useEffect(() => {
    if (isDrawingRef.current) {
      isDrawingRef.current = false;
      currentPathRef.current = [];
      lastRawDocPointRef.current = null;
      lastDrawPointRef.current = null;
      clearLiveStroke();
      redrawAllRef.current();
    }
  }, [drawingMode, showDrawings, clearLiveStroke]);

  // Clean up live stroke on unmount
  useEffect(() => {
    return () => {
      isDrawingRef.current = false;
      currentPathRef.current = [];
      lastRawDocPointRef.current = null;
      lastDrawPointRef.current = null;
      clearLiveStroke();
    };
  }, [clearLiveStroke]);

  useEffect(() => {
    if (!isSynced) return;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    // Force the ResizeObserver to pick up the real dimensions
    const { width, height } = container.getBoundingClientRect();
    if (width > 0 && height > 0) {
      canvas.width = width;
      canvas.height = height;
      redrawAllRef.current();
    }
  }, [isSynced]);

  // Attach Resize & Scroll Listeners
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    ctxRef.current = canvas.getContext('2d');
    ctxRef.current.lineCap = 'round';
    ctxRef.current.lineJoin = 'round';

    let resizeRafId = null;
    let pendingW = 0;
    let pendingH = 0;

    const resizeObserver = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      pendingW = Math.round(width);
      pendingH = Math.round(height);
      if (resizeRafId !== null) return;
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null;
        if (pendingW <= 0 || pendingH <= 0) return;
        if (canvas.width === pendingW && canvas.height === pendingH) return;
        canvas.width = pendingW;
        canvas.height = pendingH;
        redrawAllRef.current();
      });
    });

    resizeObserver.observe(container);

    // Polling for CodeMirror scroller to attach scroll listener
    const findScroller = setInterval(() => {
      const scroller = container.querySelector('.cm-scroller');
      if (scroller) {
        scrollerRef.current = scroller;
        scroller.addEventListener('scroll', redrawAll);
        redrawAll(); // Trigger immediate redraw once scroller is found
        clearInterval(findScroller);
      }
    }, 100);

    // Initial redraw to ensure visibility
    redrawAll();

    return () => {
      if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
      resizeObserver.disconnect();
      scrollerRef.current?.removeEventListener('scroll', redrawAll);
      clearInterval(findScroller);
    };
  }, [redrawAll]);

  // Ensure we redraw whenever drawings data changes
  useEffect(() => {
    redrawAll();
  }, [drawings, showDrawings, redrawAll]);

  // Mouse Handlers
  const getCoords = (e) => {
    const rect = canvasRef.current.getBoundingClientRect();
    const scroller = scrollerRef.current;
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    return {
      x,
      y,
      docX: x + (scroller?.scrollLeft || 0),
      docY: y + (scroller?.scrollTop || 0)
    };
  };

  const startDrawing = (e) => {
    if (drawingMode === 'none') return;
    const ctx = ctxRef.current;
    if (!ctx) return;

    if (flushIntervalRef.current) {
      clearInterval(flushIntervalRef.current);
      flushIntervalRef.current = null;
    }

    isDrawingRef.current = true;
    const { x, y, docX, docY } = getCoords(e);
    const startPoint = roundPoint(docX, docY);
    currentPathRef.current = [startPoint];
    lastRawDocPointRef.current = startPoint;
    lastDrawPointRef.current = { x, y };

    const activeMode = drawingMode;
    const activeColor = activeMode === 'highlight' ? HIGHLIGHT_COLOR : drawColor;
    const activeWidth = activeMode === 'erase' || activeMode === 'highlight' ? 20 : 2;

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = activeWidth;
    if (activeMode === 'highlight') ctx.strokeStyle = HIGHLIGHT_COLOR;
    else if (activeMode === 'erase') ctx.strokeStyle = '#000000';
    else ctx.strokeStyle = drawColor;
    ctx.globalCompositeOperation = 'source-over';

    let lastSentLength = 0;
    let lastSentAwareness = null;

    // Broadcast partial stroke over awareness every 50ms
    flushIntervalRef.current = setInterval(() => {
      const awareness = awarenessRef?.current;
      const pointCount = currentPathRef.current.length;
      if (pointCount < 2 || !awareness) return;
      if (pointCount === lastSentLength && awareness === lastSentAwareness) return;

      lastSentLength = pointCount;
      lastSentAwareness = awareness;

      const partialPath = {
        type: activeMode,
        color: activeColor,
        width: activeWidth,
        points: [...currentPathRef.current],
      };

      awareness.setLocalStateField('liveStroke', partialPath);
    }, LIVE_STROKE_INTERVAL_MS);
  };

  const draw = (e) => {
    if (!isDrawingRef.current) return;
    const { x, y, docX, docY } = getCoords(e);
    lastRawDocPointRef.current = roundPoint(docX, docY);
    appendDecimatedPoint(currentPathRef.current, docX, docY);

    const ctx = ctxRef.current;
    if (!ctx) return;

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = drawingMode === 'erase' ? 20 : drawingMode === 'highlight' ? 20 : 2;
    if (drawingMode === 'highlight') ctx.strokeStyle = HIGHLIGHT_COLOR;
    else if (drawingMode === 'erase') ctx.strokeStyle = '#000000';
    else ctx.strokeStyle = drawColor;
    ctx.globalCompositeOperation = 'source-over';

    ctx.beginPath();
    ctx.moveTo(lastDrawPointRef.current.x, lastDrawPointRef.current.y);
    ctx.lineTo(x, y);
    ctx.stroke();
    lastDrawPointRef.current = { x, y };
  };

  const stopDrawing = () => {
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;

    clearLiveStroke();

    const points = finalizeDecimatedPoints(currentPathRef.current, lastRawDocPointRef.current);
    currentPathRef.current = [];
    lastRawDocPointRef.current = null;
    lastDrawPointRef.current = null;

    if (points.length < 2) {
      redrawAllRef.current();
      return;
    }

    let width = 2;
    let color = drawColor;
    if (drawingMode === 'erase') width = 20;
    if (drawingMode === 'highlight') { width = 20; color = HIGHLIGHT_COLOR; }

    const ydrawings = ydrawingsRef.current;

    if (drawingMode === 'erase') {
      if (ydrawings) {
        const mutations = computeEraseMutations(
          { type: 'erase', color, width, points },
          ydrawings.toArray()
        );
        if (mutations.length > 0) {
          // Apply all cuts/deletes in one transaction so undo restores them together
          ydrawings.doc.transact(() => {
            for (let i = 0; i < mutations.length; i++) {
              const { index, replacements } = mutations[i];
              ydrawings.delete(index, 1);
              if (replacements.length > 0) {
                ydrawings.insert(index, replacements);
              }
            }
          });
          drawingUndoManagerRef.current?.stopCapturing();
        } else {
          redrawAllRef.current();
        }
      } else {
        redrawAllRef.current();
      }
      return;
    }

    const existingDrawings = ydrawings ? ydrawings.toArray() : drawings;
    const pathsToPush = prepareStrokeForCommit(
      { type: drawingMode, color, width, points },
      existingDrawings
    );

    if (ydrawings && pathsToPush.length > 0) {
      ydrawings.push(pathsToPush);
      drawingUndoManagerRef.current?.stopCapturing();
    } else {
      redrawAllRef.current();
    }
  };

  const clearDrawings = () => ydrawingsRef.current?.delete(0, ydrawingsRef.current.length);
  const undo = () => drawingUndoManagerRef.current?.undo();
  const redo = () => drawingUndoManagerRef.current?.redo();

  return {
    canvasRef,
    containerRef,
    drawingMode,
    setDrawingMode,
    drawColor,
    setDrawColor,
    showDrawings,
    setShowDrawings,
    clearDrawings,
    undo,
    redo,
    handlers: {
      onMouseDown: startDrawing,
      onMouseMove: draw,
      onMouseUp: stopDrawing,
      onMouseLeave: stopDrawing
    }
  };
}
