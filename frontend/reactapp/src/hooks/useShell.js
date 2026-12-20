// Decoupled React hook for the interactive Python REPL shell.
// Shares only taskClient, classifyPart, DisplayPane handlers, and the
// parent-owned executionLock with the Console/Run pipeline.
import { useState, useRef, useCallback } from "react";
import {
  taskClient,
  runShellChunkTask,
  getShellStatus,
  stopUiTask,
} from "../pyrunner/TaskClient.js";
import { classifyPart } from "../pyrunner/consoleParts.js";
import {
  createShellState,
  submitLine,
  appendTranscript,
  appendTranscriptBatch,
  historyPrev,
  historyNext,
  cancelBuffer,
  EOF_SENTINEL,
} from "../pyrunner/shell/shellState.js";

export function useShell({ executionLock, isLoading = false, onImage, onUiMessage }) {
  const [state, setState] = useState(createShellState);
  const stateRef = useRef(state);
  stateRef.current = state;

  const inputRef = useRef(null);
  const activeChunkIdRef = useRef(0);
  const stoppedChunkIdRef = useRef(0);
  const inputChunkIdRef = useRef(0);
  const checkingStatusRef = useRef(false);

  const focusInput = useCallback(() => {
    setTimeout(() => inputRef.current?.focus(), 0);
  }, []);

  const pushParts = useCallback(
    (parts, chunkId) => {
      if (!Array.isArray(parts) || parts.length === 0) return;

      const entries = [];
      let sawInputPrompt = false;

      for (const part of parts) {
        const classified = classifyPart(part, {
          showSystemExit: true,
          dropInputEcho: true,
          preserveInputType: true,
        });
        if (classified.kind === "image") {
          onImage?.(classified.part);
        } else if (classified.kind === "input_prompt") {
          if (stoppedChunkIdRef.current !== chunkId) {
            sawInputPrompt = true;
            inputChunkIdRef.current = chunkId;
            if (classified.text) {
              entries.push({ type: "input_prompt", text: classified.text });
            }
          }
        } else if (classified.kind === "entry") {
          entries.push({ type: classified.type, text: classified.text });
        }
      }

      if (entries.length > 0 || sawInputPrompt) {
        setState((prev) => {
          const withWaiting = sawInputPrompt
            ? { ...prev, waitingForInput: true }
            : prev;
          return entries.length > 0
            ? appendTranscriptBatch(withWaiting, entries)
            : withWaiting;
        });
      }

      if (sawInputPrompt) {
        focusInput();
      }
    },
    [onImage, focusInput]
  );

  const submit = useCallback(
    async (rawLine) => {
      const s = stateRef.current;

      if (s.waitingForInput) {
        const expectedChunkId = inputChunkIdRef.current;
        if (
          stoppedChunkIdRef.current === expectedChunkId ||
          activeChunkIdRef.current !== expectedChunkId
        ) {
          setState((prev) => ({ ...prev, waitingForInput: false }));
          return;
        }
        setState((prev) =>
          appendTranscript({ ...prev, waitingForInput: false }, "input", rawLine)
        );
        try {
          await taskClient.writeMessage(rawLine);
        } catch {
          // Ignore if chunk stopped or ended before message delivery
        }
        return;
      }

      if (isLoading || s.busy || checkingStatusRef.current) return;

      if (executionLock?.getOwner()) {
        setState((prev) =>
          appendTranscript(prev, "system", "Wait for the current run to finish.")
        );
        return;
      }

      const line = rawLine.replace(/\r\n/g, "\n");
      if (!s.buffer && line.trim() === "") {
        const { state: next } = submitLine(s, line, "complete");
        setState(next);
        focusInput();
        return;
      }

      let status = "complete";
      let candidate = s.buffer ? s.buffer + "\n" + line : line;
      let effectiveLine = line;

      checkingStatusRef.current = true;
      try {
        status = await getShellStatus(candidate);
        // When submitting a multi-line paste or recalled multi-line compound block
        // directly (without an explicit blank line), append a compound terminator
        // if that makes it complete.
        if (status === "incomplete" && !s.buffer && line.includes("\n")) {
          const withTerminator = candidate.endsWith("\n")
            ? candidate + "\n"
            : candidate + "\n\n";
          const recheck = await getShellStatus(withTerminator);
          if (recheck === "complete") {
            status = "complete";
            effectiveLine = line.endsWith("\n") ? line + "\n" : line + "\n\n";
          }
        }
      } catch {
        // Fall through as complete so worker surfaces syntax/runtime errors
        status = "complete";
      } finally {
        checkingStatusRef.current = false;
      }

      const { state: next, submit: source } = submitLine(
        stateRef.current,
        effectiveLine,
        status
      );

      if (!source) {
        setState(next);
        focusInput();
        return;
      }

      if (executionLock && !executionLock.tryAcquire("shell")) {
        setState((prev) =>
          appendTranscript(
            { ...prev, busy: false },
            "system",
            "Wait for the current run to finish."
          )
        );
        return;
      }

      const chunkId = ++activeChunkIdRef.current;
      setState(next);

      if (typeof window !== "undefined" && window.umami?.track) {
        window.umami.track("shell_chunk");
      }

      try {
        await runShellChunkTask(
          { input: source },
          (parts) => pushParts(parts, chunkId),
          () => focusInput(),
          onUiMessage
        );
      } catch (err) {
        if (stoppedChunkIdRef.current !== chunkId) {
          const errStr = String(err);
          const isInterrupt =
            err?.type === "InterruptError" || errStr.includes("KeyboardInterrupt");
          if (!isInterrupt) {
            setState((prev) => appendTranscript(prev, "error", errStr));
          }
        }
      } finally {
        executionLock?.release("shell");
        if (activeChunkIdRef.current === chunkId) {
          setState((prev) => ({
            ...prev,
            busy: false,
            waitingForInput: false,
          }));
        }
        focusInput();
      }
    },
    [executionLock, isLoading, pushParts, onUiMessage, focusInput]
  );

  const sendEof = useCallback(async () => {
    const s = stateRef.current;
    if (!s.waitingForInput) return;
    const expectedChunkId = inputChunkIdRef.current;
    if (
      stoppedChunkIdRef.current === expectedChunkId ||
      activeChunkIdRef.current !== expectedChunkId
    ) {
      setState((prev) => ({ ...prev, waitingForInput: false }));
      return;
    }
    setState((prev) =>
      appendTranscript({ ...prev, waitingForInput: false }, "system", "^D")
    );
    try {
      await taskClient.writeMessage(EOF_SENTINEL);
    } catch {
      // Ignore if execution ended before EOF delivery
    }
  }, []);

  const stop = useCallback(() => {
    const s = stateRef.current;
    if (s.buffer && !s.busy) {
      setState((prev) => cancelBuffer(prev));
      focusInput();
      return;
    }
    if (!s.busy) return;
    stoppedChunkIdRef.current = activeChunkIdRef.current;
    stopUiTask();
    taskClient.interrupt();
    setState((prev) => ({ ...prev, waitingForInput: false }));
  }, [focusInput]);

  const notifyNamespaceReset = useCallback(() => {
    if (stateRef.current.transcript.length === 0) return;
    setState((prev) =>
      appendTranscript(prev, "system", "--- Run restarted shell namespace ---")
    );
  }, []);

  const clear = useCallback(() => {
    setState((prev) => ({ ...prev, transcript: [] }));
  }, []);

  return {
    state,
    inputRef,
    submit,
    sendEof,
    stop,
    notifyNamespaceReset,
    prompt: state.waitingForInput ? "" : state.buffer ? "... " : ">>> ",
    historyPrev: (line) => historyPrev(stateRef.current, line),
    historyNext: () => historyNext(stateRef.current),
    applyHistory: (nextState) => setState(nextState),
    clear,
  };
}
