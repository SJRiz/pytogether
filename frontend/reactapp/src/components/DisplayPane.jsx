import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Maximize2, X } from "lucide-react";

function getCanvasCoords(canvas, clientX, clientY, logicalWidth, logicalHeight) {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 0, y: 0 };
  const x = Math.round(((clientX - rect.left) / rect.width) * logicalWidth);
  const y = Math.round(((clientY - rect.top) / rect.height) * logicalHeight);
  return {
    x: Math.max(0, Math.min(logicalWidth - 1, x)),
    y: Math.max(0, Math.min(logicalHeight - 1, y)),
  };
}

function PygameView({ state, runner }) {
  const { registerFrameHandler, sendUiEvent, setUiMouseState, isRunning } = runner;
  const canvasRef = useRef(null);
  const [focused, setFocused] = useState(false);
  const width = state.width || 640;
  const height = state.height || 480;

  useEffect(() => {
    const handler = (msg) => {
      const canvas = canvasRef.current;
      if (!canvas) {
        if (msg.bitmap) msg.bitmap.close();
        return;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        if (msg.bitmap) msg.bitmap.close();
        return;
      }
      if (msg.kind === "pygame_frame" && msg.bitmap) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(msg.bitmap, 0, 0);
        msg.bitmap.close();
      } else if (msg.kind === "pygame_frame_rgba" && msg.buffer) {
        const arr = new Uint8ClampedArray(msg.buffer);
        const imgData = new ImageData(arr, msg.width, msg.height);
        ctx.putImageData(imgData, 0, 0);
      }
    };
    registerFrameHandler(handler);
    return () => registerFrameHandler(null);
  }, [registerFrameHandler]);

  const sendMouse = (type, e) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { x, y } = getCanvasCoords(canvas, e.clientX, e.clientY, width, height);
    setUiMouseState(x, y, e.buttons);
    sendUiEvent({ type, x, y, button: e.button ?? 0, buttons: e.buttons ?? 0 });
  };

  const sendKey = (type, e) => {
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space", " "].includes(e.key) || e.code === "Space") {
      e.preventDefault();
    }
    sendUiEvent({
      type,
      code: e.code,
      key: e.key,
      repeat: e.repeat,
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
    });
  };

  return (
    <div className="flex flex-col items-center justify-center w-full h-full min-w-0 min-h-0 gap-1.5 select-none">
      <div className="w-full flex items-center justify-between px-2 py-1 bg-gray-800 border border-gray-700 rounded text-xs text-gray-300">
        <span className="truncate font-medium">{state.caption || "Pygame Window"}</span>
        <div className="flex items-center gap-2 flex-shrink-0">
          <span className="text-[11px] text-gray-400">
            {focused ? "Keyboard active" : "Click canvas for keys"}
          </span>
          {isRunning && (
            <button
              type="button"
              onClick={() => sendUiEvent({ type: "quit" })}
              className="p-0.5 hover:bg-gray-700 rounded text-gray-400 hover:text-red-400"
              title="Close Window (QUIT)"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>
      <div className="flex-1 min-w-0 min-h-0 w-full flex items-center justify-center">
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          tabIndex={0}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            sendUiEvent({ type: "blur" });
          }}
          onMouseMove={(e) => sendMouse("mousemove", e)}
          onMouseDown={(e) => {
            canvasRef.current?.focus();
            sendMouse("mousedown", e);
          }}
          onMouseUp={(e) => sendMouse("mouseup", e)}
          onWheel={(e) => {
            e.preventDefault();
            sendUiEvent({ type: "wheel", deltaX: e.deltaX, deltaY: e.deltaY });
          }}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={(e) => sendKey("keydown", e)}
          onKeyUp={(e) => sendKey("keyup", e)}
          className={`bg-black rounded border outline-none ${focused ? "border-blue-500" : "border-gray-700"}`}
          style={{
            maxWidth: "100%",
            maxHeight: "100%",
            aspectRatio: `${width} / ${height}`,
            objectFit: "contain",
          }}
        />
      </div>
    </div>
  );
}

function BasthonTurtleView({ state, runner }) {
  const { registerTurtleHandler, sendUiEvent, isRunning } = runner;
  const iframeRef = useRef(null);
  const readyRef = useRef(false);
  const queueRef = useRef([]);

  const flushQueue = () => {
    readyRef.current = true;
    const win = iframeRef.current?.contentWindow;
    if (win && queueRef.current.length > 0) {
      const pending = queueRef.current.splice(0);
      pending.forEach((command) => {
        win.postMessage({ source: "basthon-turtle", type: "command", command }, "*");
      });
    }
  };

  useLayoutEffect(() => {
    readyRef.current = false;
    queueRef.current = [];

    const handleCommand = (command) => {
      const win = iframeRef.current?.contentWindow;
      if (readyRef.current && win) {
        win.postMessage({ source: "basthon-turtle", type: "command", command }, "*");
      } else {
        queueRef.current.push(command);
      }
    };

    const handleMessage = (e) => {
      if (e.source !== iframeRef.current?.contentWindow) return;
      const msg = e.data;
      if (!msg || msg.source !== "basthon-turtle") return;
      if (msg.type === "ready") {
        flushQueue();
      } else if (msg.type === "event") {
        sendUiEvent({ type: "bt_event", event: msg.event });
      }
    };

    window.addEventListener("message", handleMessage);
    registerTurtleHandler(handleCommand);

    return () => {
      window.removeEventListener("message", handleMessage);
      registerTurtleHandler(null);
    };
  }, [state.sessionId, registerTurtleHandler, sendUiEvent]);

  return (
    <div className="flex flex-col w-full h-full min-w-0 min-h-0 gap-1.5 select-none">
      <div className="w-full min-w-0 flex items-center justify-between px-2 py-1 bg-gray-800 border border-gray-700 rounded text-xs text-gray-300">
        <span className="truncate font-medium">{state.title || "Basthon Turtle"}</span>
        {isRunning && (
          <button
            type="button"
            onClick={() => sendUiEvent({ type: "quit" })}
            className="p-0.5 hover:bg-gray-700 rounded text-gray-400 hover:text-red-400"
            title="Close Turtle Window"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      <div className="flex-1 min-w-0 min-h-0 w-full rounded border border-gray-700 overflow-hidden bg-white">
        <iframe
          key={state.sessionId}
          ref={iframeRef}
          srcDoc={state.html}
          sandbox="allow-scripts"
          onLoad={flushQueue}
          title="Basthon Turtle Graphics"
          className="w-full h-full border-0 block"
        />
      </div>
    </div>
  );
}

function TkinterWebView({ state, runner }) {
  const { registerTkwebHandler, sendUiEvent, isRunning } = runner;
  const iframeRef = useRef(null);
  const portRef = useRef(null);
  const guiPortRef = useRef(null);
  const queueRef = useRef([]);

  useEffect(() => {
    portRef.current = null;
    guiPortRef.current = null;
    queueRef.current = [];

    const handleSend = (msg) => {
      if (portRef.current) {
        portRef.current.postMessage(JSON.stringify(msg));
      } else {
        queueRef.current.push(msg);
      }
    };

    registerTkwebHandler(handleSend);
    return () => {
      registerTkwebHandler(null);
      if (portRef.current) portRef.current.close();
      if (guiPortRef.current) guiPortRef.current.close();
      portRef.current = null;
      guiPortRef.current = null;
    };
  }, [state.sessionId, registerTkwebHandler]);

  const handleIframeLoad = () => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;

    if (portRef.current) portRef.current.close();
    if (guiPortRef.current) guiPortRef.current.close();

    const ch = new MessageChannel();
    const guiCh = new MessageChannel();

    ch.port1.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        sendUiEvent({ type: "tkweb_msg", cid: state.cid, msg });
      } catch {
        // ignore invalid client payloads
      }
    };

    guiCh.port1.onmessage = () => {};

    portRef.current = ch.port1;
    guiPortRef.current = guiCh.port1;

    win.postMessage(ch.port2, "*", [ch.port2]);
    win.postMessage({ type: "gui-port", port: guiCh.port2 }, "*", [guiCh.port2]);

    if (queueRef.current.length > 0) {
      const pending = queueRef.current.splice(0);
      pending.forEach((msg) => {
        ch.port1.postMessage(JSON.stringify(msg));
      });
    }
  };

  const handleFitWindow = () => {
    const win = iframeRef.current?.contentWindow;
    if (win) {
      win.postMessage({ source: "pytogether-tkweb", type: "fit" }, "*");
    }
  };

  return (
    <div className="flex flex-col w-full h-full min-w-0 min-h-0 gap-1.5">
      <div className="w-full min-w-0 flex items-center justify-between px-2 py-1 bg-gray-800 border border-gray-700 rounded text-xs text-gray-300 select-none">
        <span className="truncate font-medium">Tkinter (tkinter-web-backend)</span>
        <div className="flex items-center gap-1 flex-shrink-0">
          {!state.closed && (
            <button
              type="button"
              onClick={handleFitWindow}
              className="p-0.5 hover:bg-gray-700 rounded text-gray-400 hover:text-blue-400"
              title="Fit Tkinter Window to Pane (or drag window corner/edges)"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          )}
          {isRunning && !state.closed && (
            <button
              type="button"
              onClick={() => sendUiEvent({ type: "quit" })}
              className="p-0.5 hover:bg-gray-700 rounded text-gray-400 hover:text-red-400"
              title="Close Tkinter Window"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>
      <div className="flex-1 min-w-0 min-h-0 w-full rounded border border-gray-700 overflow-hidden bg-slate-900">
        <iframe
          key={state.sessionId}
          ref={iframeRef}
          srcDoc={state.html}
          sandbox="allow-scripts"
          onLoad={handleIframeLoad}
          title="Tkinter Window"
          className="w-full h-full border-0 block"
        />
      </div>
    </div>
  );
}

export default function DisplayPane({ runner }) {
  const { displayMode, displayState } = runner;
  if (!displayMode || !displayState) return null;

  if (displayMode === "image") {
    return (
      <img
        src={displayState.src}
        alt="Plot"
        style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", background: "white" }}
      />
    );
  }

  if (displayMode === "pygame") {
    return <PygameView state={displayState} runner={runner} />;
  }

  if (displayMode === "turtle") {
    return <BasthonTurtleView state={displayState} runner={runner} />;
  }

  if (displayMode === "tkinter") {
    return <TkinterWebView state={displayState} runner={runner} />;
  }

  return null;
}
