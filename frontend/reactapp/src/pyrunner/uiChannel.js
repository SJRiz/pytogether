/**
 * Dual-mode synchronous event bridge between the main React thread and Pyodide Web Worker.
 * Uses a lock-free SPSC SharedArrayBuffer ring buffer when cross-origin isolated,
 * and falls back to ServiceWorker fetch long-polling otherwise.
 */

const CTRL_INTS = 16;
const CTRL_BYTES = CTRL_INTS * 4;
const RING_BYTES = 64 * 1024;

// Int32 indices in control header
const IDX_HEAD = 0; // written by main thread
const IDX_TAIL = 1; // written by worker
const IDX_SEQ = 2;  // incremented & notified by main thread
const IDX_STOP = 3; // 1 when stop requested
const IDX_MOUSE_X = 4;
const IDX_MOUSE_Y = 5;
const IDX_MOUSE_BTN = 6;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const UI_BRIDGE_PREFIX = '/__pytogether_ui__/';

export function createUiChannel() {
  if (typeof SharedArrayBuffer !== 'undefined') {
    const sab = new SharedArrayBuffer(CTRL_BYTES + RING_BYTES);
    const ctrl = new Int32Array(sab, 0, CTRL_INTS);
    const ring = new Uint8Array(sab, CTRL_BYTES, RING_BYTES);

    return {
      mode: 'sab',
      sab,
      reset() {
        Atomics.store(ctrl, IDX_HEAD, 0);
        Atomics.store(ctrl, IDX_TAIL, 0);
        Atomics.store(ctrl, IDX_SEQ, 0);
        Atomics.store(ctrl, IDX_STOP, 0);
        Atomics.store(ctrl, IDX_MOUSE_X, 0);
        Atomics.store(ctrl, IDX_MOUSE_Y, 0);
        Atomics.store(ctrl, IDX_MOUSE_BTN, 0);
      },
      setMouseState(x, y, buttons) {
        Atomics.store(ctrl, IDX_MOUSE_X, x | 0);
        Atomics.store(ctrl, IDX_MOUSE_Y, y | 0);
        if (typeof buttons === 'number') {
          Atomics.store(ctrl, IDX_MOUSE_BTN, buttons | 0);
        }
      },
      push(runId, event) {
        if (event && event.type === 'mousemove') {
          Atomics.store(ctrl, IDX_MOUSE_X, event.x | 0);
          Atomics.store(ctrl, IDX_MOUSE_Y, event.y | 0);
        }
        if (event && typeof event.buttons === 'number') {
          Atomics.store(ctrl, IDX_MOUSE_BTN, event.buttons | 0);
        }
        const bytes = encoder.encode(JSON.stringify(event));
        const needed = 4 + bytes.length;
        const head = Atomics.load(ctrl, IDX_HEAD);
        const tail = Atomics.load(ctrl, IDX_TAIL);
        const used = (head - tail + RING_BYTES) % RING_BYTES;
        const free = RING_BYTES - 1 - used;
        if (needed > free) {
          // Drop oldest / skip overflowed mousemove rather than corrupting ring
          if (event && event.type === 'mousemove') return;
          return;
        }
        // Write 4-byte little-endian length
        const lenBuf = [
          bytes.length & 0xff,
          (bytes.length >>> 8) & 0xff,
          (bytes.length >>> 16) & 0xff,
          (bytes.length >>> 24) & 0xff,
        ];
        let pos = head;
        for (let i = 0; i < 4; i++) {
          ring[pos] = lenBuf[i];
          pos = (pos + 1) % RING_BYTES;
        }
        const firstChunk = Math.min(bytes.length, RING_BYTES - pos);
        ring.set(bytes.subarray(0, firstChunk), pos);
        if (firstChunk < bytes.length) {
          ring.set(bytes.subarray(firstChunk), 0);
        }
        pos = (pos + bytes.length) % RING_BYTES;
        Atomics.store(ctrl, IDX_HEAD, pos);
        Atomics.add(ctrl, IDX_SEQ, 1);
        Atomics.notify(ctrl, IDX_SEQ);
      },
      signalStop() {
        Atomics.store(ctrl, IDX_STOP, 1);
        Atomics.add(ctrl, IDX_SEQ, 1);
        Atomics.notify(ctrl, IDX_SEQ);
      },
    };
  }

  // ServiceWorker fallback queue
  let pendingBatch = [];
  let flushScheduled = false;
  let activeRunId = null;
  let sendChain = Promise.resolve();

  const flushToSw = (runId) => {
    flushScheduled = false;
    if (!pendingBatch.length || !runId) return;
    const events = pendingBatch;
    pendingBatch = [];
    sendChain = sendChain
      .then(() =>
        fetch(`${UI_BRIDGE_PREFIX}push`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runId, events }),
        }),
      )
      .catch(() => {});
  };

  return {
    mode: 'sw',
    sab: null,
    reset(runId) {
      pendingBatch = [];
      flushScheduled = false;
      activeRunId = runId || null;
      if (runId) {
        fetch(`${UI_BRIDGE_PREFIX}clear`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runId }),
        }).catch(() => {});
      }
    },
    setMouseState() {},
    push(runId, event) {
      const targetRunId = runId || activeRunId;
      if (!targetRunId) return;
      // Coalesce consecutive mousemove events in the same microtask
      if (
        event?.type === 'mousemove' &&
        pendingBatch.length > 0 &&
        pendingBatch[pendingBatch.length - 1]?.type === 'mousemove'
      ) {
        pendingBatch[pendingBatch.length - 1] = event;
      } else {
        pendingBatch.push(event);
      }
      if (!flushScheduled) {
        flushScheduled = true;
        queueMicrotask(() => flushToSw(targetRunId));
      }
    },
    signalStop(runId) {
      const targetRunId = runId || activeRunId;
      if (!targetRunId) return;
      fetch(`${UI_BRIDGE_PREFIX}push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: targetRunId, events: [{ type: '__stop__' }] }),
      }).catch(() => {});
    },
  };
}

/**
 * Worker-side consumer for uiChannel.
 */
export function createWorkerEventReader(sab, runId, interruptBuffer, swPollBaseUrl = UI_BRIDGE_PREFIX) {
  let lastSwPollMs = 0;

  const isInterrupted = () => {
    if (interruptBuffer && interruptBuffer[0] === 2) return true;
    if (sab) {
      const ctrl = new Int32Array(sab, 0, CTRL_INTS);
      if (Atomics.load(ctrl, IDX_STOP) !== 0) return true;
    }
    return false;
  };

  const readSabEvents = () => {
    const ctrl = new Int32Array(sab, 0, CTRL_INTS);
    const ring = new Uint8Array(sab, CTRL_BYTES, RING_BYTES);
    const out = [];
    let tail = Atomics.load(ctrl, IDX_TAIL);
    const head = Atomics.load(ctrl, IDX_HEAD);
    while (tail !== head) {
      let len = 0;
      for (let i = 0; i < 4; i++) {
        len |= ring[tail] << (i * 8);
        tail = (tail + 1) % RING_BYTES;
      }
      len = len >>> 0;
      if (len === 0 || len > RING_BYTES) {
        // Corrupt/reset safeguard
        Atomics.store(ctrl, IDX_TAIL, head);
        break;
      }
      const bytes = new Uint8Array(len);
      const firstChunk = Math.min(len, RING_BYTES - tail);
      bytes.set(ring.subarray(tail, tail + firstChunk), 0);
      if (firstChunk < len) {
        bytes.set(ring.subarray(0, len - firstChunk), firstChunk);
      }
      tail = (tail + len) % RING_BYTES;
      try {
        out.push(JSON.parse(decoder.decode(bytes)));
      } catch {
        // ignore malformed entry
      }
    }
    Atomics.store(ctrl, IDX_TAIL, tail);
    return out;
  };

  const pollSw = (waitMs) => {
    if (!runId) return { events: [], ok: false };
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${swPollBaseUrl}poll`, false);
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.send(JSON.stringify({ runId, waitMs }));
      if (xhr.status === 200) {
        const parsed = JSON.parse(xhr.responseText || '{}');
        return { events: Array.isArray(parsed.events) ? parsed.events : [], ok: true };
      }
    } catch {
      // Service worker may not be active
    }
    return { events: [], ok: false };
  };

  return {
    isInterrupted,
    getMouseState() {
      if (!sab) return null;
      const ctrl = new Int32Array(sab, 0, CTRL_INTS);
      return {
        x: Atomics.load(ctrl, IDX_MOUSE_X),
        y: Atomics.load(ctrl, IDX_MOUSE_Y),
        buttons: Atomics.load(ctrl, IDX_MOUSE_BTN),
      };
    },
    sleep(ms, fallbackSleep = null) {
      if (ms <= 0) return;
      if (sab) {
        const ctrl = new Int32Array(sab, 0, CTRL_INTS);
        const deadline = performance.now() + ms;
        while (!isInterrupted()) {
          const remaining = deadline - performance.now();
          if (remaining <= 0) break;
          const seq = Atomics.load(ctrl, IDX_SEQ);
          Atomics.wait(ctrl, IDX_SEQ, seq, Math.min(remaining, 50));
        }
        return;
      }
      if (fallbackSleep) {
        fallbackSleep(ms);
      }
    },
    pollEvents(waitMs = 0, fallbackSleep = null) {
      if (sab) {
        let events = readSabEvents();
        if (events.length > 0 || waitMs <= 0 || isInterrupted()) {
          return events;
        }
        const ctrl = new Int32Array(sab, 0, CTRL_INTS);
        const deadline = performance.now() + waitMs;
        while (true) {
          const seq = Atomics.load(ctrl, IDX_SEQ);
          events = readSabEvents();
          if (events.length > 0 || isInterrupted()) return events;
          const remaining = deadline - performance.now();
          if (remaining <= 0) return [];
          Atomics.wait(ctrl, IDX_SEQ, seq, Math.min(remaining, 50));
          events = readSabEvents();
          if (events.length > 0 || isInterrupted()) return events;
          if (performance.now() >= deadline) return [];
        }
      }

      // ServiceWorker fallback
      const now = performance.now();
      if (waitMs <= 0) {
        // Throttle tight non-blocking polls to ~60Hz
        if (now - lastSwPollMs < 14) return [];
        lastSwPollMs = now;
        return pollSw(0).events;
      }

      const deadline = now + waitMs;
      while (true) {
        if (isInterrupted()) return [];
        const remaining = deadline - performance.now();
        if (remaining <= 0) return [];
        const slice = Math.min(remaining, 200);
        const { events, ok } = pollSw(slice);
        if (events.length > 0 || isInterrupted()) return events;
        if (!ok && fallbackSleep) {
          fallbackSleep(Math.min(remaining, 50));
        }
        if (performance.now() >= deadline) return [];
      }
    },
  };
}
