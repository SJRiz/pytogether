import { useState, useEffect, useRef, useCallback } from "react";
import {
  runCodeTask,
  taskClient,
  pushUiEvent,
  setUiMouseState,
  stopUiTask,
} from "../pyrunner/TaskClient.js";

function playBase64Audio(base64Data, volume = 1.0, loops = 0) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!playBase64Audio.ctx) {
      playBase64Audio.ctx = new AudioCtx();
    }
    const ctx = playBase64Audio.ctx;
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    const binStr = atob(base64Data);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) {
      bytes[i] = binStr.charCodeAt(i);
    }
    ctx.decodeAudioData(bytes.buffer.slice(0))
      .then((audioBuf) => {
        const src = ctx.createBufferSource();
        const gain = ctx.createGain();
        gain.gain.value = Math.max(0, Math.min(1, volume));
        src.buffer = audioBuf;
        src.loop = loops === -1;
        src.connect(gain);
        gain.connect(ctx.destination);
        src.start(0);
      })
      .catch(() => {});
  } catch {
    // Ignore audio playback errors
  }
}

export function usePyRunner() {
  const [isLoading, setIsLoading] = useState(true);
  const [isRunning, setIsRunning] = useState(false);
  const [waitingForInput, setWaitingForInput] = useState(false);
  const [consoleOutput, setConsoleOutput] = useState([]);
  const [plotSrc, setPlotSrcState] = useState(null);
  const [displayMode, setDisplayMode] = useState(null); // null | 'image' | 'pygame' | 'turtle' | 'tkinter'
  const [displayState, setDisplayState] = useState(null);
  const [errorLine, setErrorLine] = useState(null);

  const inputRef = useRef(null);
  const terminalRef = useRef(null);
  const frameHandlerRef = useRef(null);
  const activeRunIdRef = useRef(0);
  const stoppedRunIdRef = useRef(0);
  const pendingFrameRef = useRef(null);
  const turtleHandlerRef = useRef(null);
  const pendingTurtleCmdsRef = useRef([]);
  const tkwebHandlerRef = useRef(null);
  const pendingTkwebMsgsRef = useRef([]);

  const setPlotSrc = useCallback((src) => {
    setPlotSrcState(src);
    if (src) {
      setDisplayMode("image");
      setDisplayState({ src });
    } else {
      setDisplayMode((prev) => (prev === "image" ? null : prev));
      setDisplayState((prev) => (prev?.src ? null : prev));
    }
  }, []);

  const clearDisplay = useCallback(() => {
    if (pendingFrameRef.current?.bitmap) {
      pendingFrameRef.current.bitmap.close();
    }
    pendingFrameRef.current = null;
    pendingTurtleCmdsRef.current = [];
    pendingTkwebMsgsRef.current = [];
    setPlotSrcState(null);
    setDisplayMode(null);
    setDisplayState(null);
  }, []);

  const registerFrameHandler = useCallback((handler) => {
    frameHandlerRef.current = handler;
    if (handler && pendingFrameRef.current) {
      const frame = pendingFrameRef.current;
      pendingFrameRef.current = null;
      handler(frame);
    }
  }, []);

  const registerTurtleHandler = useCallback((handler) => {
    turtleHandlerRef.current = handler;
    if (handler && pendingTurtleCmdsRef.current.length > 0) {
      const queued = pendingTurtleCmdsRef.current.splice(0);
      queued.forEach((cmd) => handler(cmd));
    }
  }, []);

  const registerTkwebHandler = useCallback((handler) => {
    tkwebHandlerRef.current = handler;
    if (handler && pendingTkwebMsgsRef.current.length > 0) {
      const queued = pendingTkwebMsgsRef.current.splice(0);
      queued.forEach((msg) => handler(msg));
    }
  }, []);

  const clearConsole = useCallback(() => {
    setConsoleOutput([]);
  }, []);

  const addConsoleEntry = useCallback((content, type = "output", timestamp = new Date()) => {
    setConsoleOutput((prev) => {
      const strippedContent = content.replace(/^\r+/, "");

      if (content.startsWith("\r") && strippedContent.trim() === "") {
        return [
          ...prev,
          { id: Date.now() + Math.random(), content: strippedContent, type, timestamp },
        ];
      }

      if (content.startsWith("\r") && prev.length > 0) {
        const lastEntry = prev[prev.length - 1];

        if (lastEntry.content.endsWith("\n")) {
          return [
            ...prev,
            { id: Date.now() + Math.random(), content: strippedContent, type, timestamp },
          ];
        }

        if (lastEntry.type === type) {
          return [
            ...prev.slice(0, -1),
            { ...lastEntry, content: strippedContent, timestamp },
          ];
        }
      }

      return [
        ...prev,
        { id: Date.now() + Math.random(), content: strippedContent, type, timestamp },
      ];
    });
  }, []);

  // Initialize Pyodide
  useEffect(() => {
    const init = async () => {
      setIsLoading(true);
      addConsoleEntry("Loading Python interpreter...", "system");
      try {
        await taskClient.call(taskClient.workerProxy.init);
        addConsoleEntry("Interpreter loaded.", "system");
      } catch (err) {
        addConsoleEntry(`Failed to load: ${err.message}`, "error");
        addConsoleEntry(`Please refresh your page and don't tab out.`, "error");
      } finally {
        setIsLoading(false);
      }
    };
    init();
  }, [addConsoleEntry]);

  // Configure callbacks
  useEffect(() => {
    terminalRef.current = {
      pushToStdout: (parts) => {
        parts.forEach((part) => {
          if (part.type === "show_image") {
            const src = `data:image/${part.format};base64,${part.data}`;
            setPlotSrcState(src);
            setDisplayMode("image");
            setDisplayState({ src });
          } else if (part.type === "system") {
            addConsoleEntry(part.text, "system");
          } else if (part.type === "input_prompt") {
            if (stoppedRunIdRef.current !== activeRunIdRef.current) {
              addConsoleEntry(part.text, "system");
              setWaitingForInput(true);
            }
          } else if (part.type === "internal_error" || part.type === "stderr") {
            if (part.text.includes("TqdmMonitorWarning")) return;
            if (!part.text.trim()) return;
            if (part.text.includes("SystemExit:")) return;

            const isProgressBar = part.text.startsWith("\r");
            const logType = isProgressBar ? "output" : "error";

            addConsoleEntry(part.text, logType);

            if (!isProgressBar) {
              const matches = [...part.text.matchAll(/File "\/main\.py", line (\d+)/g)];
              if (matches.length > 0) {
                const lastMatch = matches[matches.length - 1];
                setErrorLine(parseInt(lastMatch[1], 10));
              }
            }
          } else {
            addConsoleEntry(part.text, "output");
          }
        });
      },
      handleUiMessage: (msg) => {
        if (!msg || !msg.kind) return;

        if (msg.kind === "pygame_init") {
          setDisplayMode("pygame");
          setDisplayState({
            width: msg.width || 640,
            height: msg.height || 480,
            caption: msg.caption || "Pygame Window",
          });
        } else if (msg.kind === "pygame_caption") {
          setDisplayState((prev) => (prev ? { ...prev, caption: msg.caption } : prev));
        } else if (msg.kind === "pygame_frame" || msg.kind === "pygame_frame_rgba") {
          if (frameHandlerRef.current) {
            frameHandlerRef.current(msg);
          } else {
            if (pendingFrameRef.current?.bitmap) {
              pendingFrameRef.current.bitmap.close();
            }
            pendingFrameRef.current = msg;
          }
        } else if (msg.kind === "pygame_sound") {
          playBase64Audio(msg.data, msg.volume, msg.loops);
        } else if (msg.kind === "bt_init") {
          pendingTurtleCmdsRef.current = msg.command ? [msg.command] : [];
          setDisplayMode("turtle");
          setDisplayState({
            html: msg.html,
            title: msg.title || "Basthon Turtle",
            sessionId: Date.now() + Math.random(),
          });
        } else if (msg.kind === "bt_title") {
          setDisplayState((prev) =>
            prev ? { ...prev, title: msg.title || "Basthon Turtle" } : prev
          );
        } else if (msg.kind === "bt_command") {
          if (turtleHandlerRef.current) {
            turtleHandlerRef.current(msg.command);
          } else {
            pendingTurtleCmdsRef.current.push(msg.command);
          }
        } else if (msg.kind === "tkweb_open") {
          pendingTkwebMsgsRef.current = [];
          setDisplayMode("tkinter");
          setDisplayState({
            cid: msg.cid,
            html: msg.html,
            sessionId: Date.now() + Math.random(),
            closed: false,
          });
        } else if (msg.kind === "tkweb_send") {
          if (tkwebHandlerRef.current) {
            tkwebHandlerRef.current(msg.message);
          } else {
            pendingTkwebMsgsRef.current.push(msg.message);
          }
        } else if (msg.kind === "tkweb_closed") {
          setDisplayState((prev) => (prev ? { ...prev, closed: true } : prev));
        }
      },
      clearStdout: () => {
        setConsoleOutput([]);
        clearDisplay();
      },
      focusTerminal: () => inputRef.current?.focus(),
    };
  }, [addConsoleEntry, clearDisplay]);

  const sendUiEvent = useCallback((event) => {
    pushUiEvent(event);
  }, []);

  const runCode = async (codeString) => {
    if (isLoading || isRunning) return;
    const runId = ++activeRunIdRef.current;
    setIsRunning(true);
    setErrorLine(null);
    clearDisplay();
    addConsoleEntry(">>> Running...", "input");

    try {
      await runCodeTask(
        { input: codeString },
        (parts) => terminalRef.current.pushToStdout(parts),
        () => terminalRef.current.focusTerminal(),
        (msg) => terminalRef.current.handleUiMessage(msg)
      );
      if (!waitingForInput && stoppedRunIdRef.current !== runId) {
        addConsoleEntry(">>> Completed", "system");
      }
    } catch (err) {
      if (stoppedRunIdRef.current === runId) {
        return;
      }
      const errStr = err.toString();
      const isSystemExit = err.type === "SystemExit" || errStr.includes("SystemExit");
      const isInterrupt = err.type === "InterruptError" || errStr.includes("KeyboardInterrupt");

      if (isSystemExit) {
        addConsoleEntry(">>> Program exited", "system");
      } else if (!isInterrupt) {
        addConsoleEntry(errStr, "error");
      }
    } finally {
      if (!waitingForInput && activeRunIdRef.current === runId) {
        setIsRunning(false);
      }
    }
  };

  const stopCode = () => {
    stoppedRunIdRef.current = activeRunIdRef.current;
    stopUiTask();
    taskClient.interrupt();
    setWaitingForInput(false);
    setIsRunning(false);
    addConsoleEntry(">>> Stopped by user", "system");
  };

  const submitInput = async (value) => {
    if (!waitingForInput) return;
    addConsoleEntry(value, "input");
    setWaitingForInput(false);
    try {
      await taskClient.writeMessage(value);
    } catch {
      // Ignore if execution ended or was stopped before message delivery
    }
  };

  return {
    isLoading,
    isRunning,
    waitingForInput,
    consoleOutput,
    plotSrc,
    displayMode,
    displayState,
    errorLine,
    inputRef,
    runCode,
    stopCode,
    submitInput,
    setConsoleOutput,
    clearConsole,
    setErrorLine,
    setPlotSrc,
    clearDisplay,
    registerFrameHandler,
    registerTurtleHandler,
    registerTkwebHandler,
    sendUiEvent,
    setUiMouseState,
  };
}
