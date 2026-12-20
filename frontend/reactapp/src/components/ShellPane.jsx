import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { ArrowDown, RefreshCw, Send, Square } from "lucide-react";
import ConsoleEntry from "./ConsoleEntry";
import { applyTabIndent } from "../pyrunner/shell/shellState";

export default function ShellPane({
  shell,
  isLoading = false,
  isRunActive = false,
  indentSize = 4,
  onOpenSyncTeaser = null,
}) {
  const [line, setLine] = useState("");
  const containerRef = useRef(null);
  const scrollRef = useRef(null);
  const atBottomRef = useRef(true);
  const pendingSelectionRef = useRef(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const { state } = shell;

  const isInputDisabled =
    isLoading || isRunActive || (state.busy && !state.waitingForInput);

  // Restore caret/selection after programmatic edits (e.g., Tab / Shift+Tab)
  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    const el = shell.inputRef.current;
    if (pending && el) {
      pendingSelectionRef.current = null;
      el.setSelectionRange(pending.start, pending.end);
    }
  }, [line, shell.inputRef]);

  // Auto-resize textarea to match single or multi-line content
  useEffect(() => {
    const el = shell.inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [line, shell.inputRef]);

  // Keep transcript scrolled to bottom when user hasn't scrolled up
  useEffect(() => {
    const el = scrollRef.current;
    if (el && atBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [state.transcript]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    atBottomRef.current = atBottom;
    setShowScrollToBottom(!atBottom);
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    atBottomRef.current = true;
    setShowScrollToBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const submitCurrentLine = () => {
    if (isInputDisabled) return;
    const value = line;
    setLine("");
    atBottomRef.current = true;
    shell.submit(value);
  };

  // Keep focus inside ShellPane while a chunk runs so Ctrl+C immediately interrupts
  useEffect(() => {
    if (state.busy && !state.waitingForInput) {
      containerRef.current?.focus();
    }
  }, [state.busy, state.waitingForInput]);

  const onContainerKeyDown = (e) => {
    if (e.key === "c" && e.ctrlKey && !e.metaKey && state.busy) {
      const selection = window.getSelection();
      if (!selection || selection.toString().length === 0) {
        e.preventDefault();
        shell.stop();
      }
    }
  };

  const onKeyDown = (e) => {
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey && !state.waitingForInput) {
      e.preventDefault();
      const target = e.currentTarget;
      const res = applyTabIndent(line, target.selectionStart, target.selectionEnd, {
        shiftKey: e.shiftKey,
        indentSize,
      });
      pendingSelectionRef.current = {
        start: res.selectionStart,
        end: res.selectionEnd,
      };
      setLine(res.value);
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitCurrentLine();
      return;
    }

    if (e.key === "c" && e.ctrlKey && !e.metaKey) {
      const target = e.currentTarget;
      const hasSelection = target.selectionStart !== target.selectionEnd;
      if (state.busy || state.buffer || !hasSelection) {
        e.preventDefault();
        if (state.busy || state.buffer) {
          shell.stop();
        } else if (line) {
          setLine("");
        }
      }
      return;
    }

    if (e.key === "d" && e.ctrlKey && !e.metaKey && state.waitingForInput && line === "") {
      e.preventDefault();
      shell.sendEof();
      return;
    }

    if (e.key === "ArrowUp" && !state.buffer && !state.waitingForInput) {
      const firstNewline = line.indexOf("\n");
      const cursorOnFirstLine =
        firstNewline === -1 || e.currentTarget.selectionStart <= firstNewline;
      if (cursorOnFirstLine) {
        e.preventDefault();
        const r = shell.historyPrev(line);
        shell.applyHistory(r.state);
        setLine(r.line ?? line);
      }
      return;
    }

    if (e.key === "ArrowDown" && !state.buffer && !state.waitingForInput) {
      const lastNewline = line.lastIndexOf("\n");
      const cursorOnLastLine =
        lastNewline === -1 || e.currentTarget.selectionStart > lastNewline;
      if (cursorOnLastLine) {
        e.preventDefault();
        const r = shell.historyNext();
        shell.applyHistory(r.state);
        if (r.line !== null) setLine(r.line);
      }
    }
  };

  const onPaste = (e) => {
    if (state.waitingForInput || isInputDisabled) return;
    const text = e.clipboardData.getData("text");
    if (text.includes("\n")) {
      e.preventDefault();
      const normalized = text.replace(/\r\n/g, "\n");
      const combined = line ? line + normalized : normalized;
      setLine("");
      atBottomRef.current = true;
      shell.submit(combined);
    }
  };

  const handleContainerClick = () => {
    const selection = window.getSelection();
    if (selection && selection.toString().length > 0) return;
    shell.inputRef.current?.focus();
  };

  const placeholder = isLoading
    ? "Loading Python interpreter..."
    : isRunActive
      ? "Wait for Console run to finish..."
      : state.waitingForInput
        ? "Enter input (Ctrl+D for EOF)..."
        : state.busy
          ? "Running..."
          : state.buffer
            ? "Continue block (Enter on blank line to run)..."
            : "Type Python expression or statement...";

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      onKeyDown={onContainerKeyDown}
      className="flex flex-col flex-1 min-h-0 bg-gray-900 outline-none"
      onClick={handleContainerClick}
    >
      {/* Subtle info bar */}
      <div className="px-3 py-1.5 bg-gray-800/70 border-b border-gray-700/70 flex items-center justify-between gap-2 text-[11px] text-gray-400 flex-shrink-0">
        <span className="truncate">
          Local to you (not shared) · Run resets namespace
        </span>
        {isLoading ? (
          <span className="text-yellow-400 flex-shrink-0">Loading...</span>
        ) : isRunActive ? (
          <span className="text-amber-400 flex-shrink-0">Console running</span>
        ) : state.waitingForInput ? (
          <span className="text-blue-400 animate-pulse flex-shrink-0">
            Waiting for input...
          </span>
        ) : state.busy ? (
          <span className="text-green-400 animate-pulse flex-shrink-0">
            Running...
          </span>
        ) : null}
      </div>

      {/* Scrollable transcript */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="flex-1 p-3 md:p-4 overflow-y-auto font-mono text-xs md:text-sm space-y-0.5 scrollbar-hide min-h-0"
          style={{ scrollbarWidth: "none" }}
        >
          {state.transcript.length === 0 ? (
            <div className="text-gray-400 text-xs space-y-2 leading-relaxed font-sans">
              <p className="text-gray-300 font-medium">
                Python Interactive Shell (IDLE semantics)
              </p>
              <p>
                Type an expression or statement and press{" "}
                <span className="font-mono text-gray-200">Enter</span> (
                <span className="font-mono text-gray-200">Shift+Enter</span> for
                a newline,{" "}
                <span className="font-mono text-gray-200">Ctrl+C</span> to
                interrupt,{" "}
                <span className="font-mono text-gray-200">Ctrl+D</span> for
                EOF).
              </p>
              <p className="text-gray-500">
                Continues in the namespace left behind by{" "}
                <span className="text-gray-300">Run</span>; clicking{" "}
                <span className="text-gray-300">Run</span> restarts the shell
                namespace. Libraries like numpy, pandas, matplotlib, turtle, and
                pygame auto-install on import.
              </p>
              <p className="text-gray-500">
                This shell is local to your browser (other room members cannot
                see it). Leftover{" "}
                <span className="font-mono">asyncio.create_task()</span>{" "}
                background tasks are cancelled when a prompt finishes.
              </p>
              {onOpenSyncTeaser && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSyncTeaser();
                  }}
                  className="mt-1 inline-flex items-center gap-1.5 px-2.5 py-1 bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-200 rounded-md transition-colors text-xs font-medium cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3 text-indigo-300" />
                  <span>Share shell with room</span>
                  <span className="px-1 py-0.5 rounded text-[9px] font-bold uppercase tracking-wide bg-indigo-500/30 text-indigo-200 leading-none">
                    Pro
                  </span>
                </button>
              )}
            </div>
          ) : (
            state.transcript.map((entry) => (
              <ConsoleEntry key={entry.id} entry={entry} compact={true} />
            ))
          )}
        </div>

        {showScrollToBottom && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              scrollToBottom();
            }}
            className="absolute bottom-3 right-3 z-10 flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-blue-600/90 hover:bg-blue-500 text-white text-xs shadow-lg backdrop-blur-sm transition-colors"
            title="Scroll to Bottom"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            <span>Latest</span>
          </button>
        )}
      </div>

      {/* Sticky shell input bar */}
      <div
        className="border-t border-gray-700 bg-gray-800 p-2.5 flex items-start gap-2 flex-shrink-0"
        onClick={(e) => e.stopPropagation()}
      >
        {shell.prompt && (
          <span className="font-mono text-sm text-blue-400 pt-1.5 select-none flex-shrink-0">
            {shell.prompt.trimEnd()}
          </span>
        )}
        <textarea
          ref={shell.inputRef}
          rows={1}
          data-shell-input="true"
          value={line}
          onChange={(e) => setLine(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          disabled={isInputDisabled}
          className="flex-1 bg-gray-700 text-white px-2.5 py-1.5 rounded text-xs md:text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50 disabled:cursor-not-allowed resize-none leading-5 max-h-40 overflow-y-auto"
          placeholder={placeholder}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
        />
        {state.waitingForInput && (
          <button
            type="button"
            onClick={submitCurrentLine}
            className="p-2 bg-blue-600 hover:bg-blue-700 text-white rounded flex-shrink-0"
            title="Send Input"
          >
            <Send className="h-4 w-4" />
          </button>
        )}
        {state.busy && (
          <button
            type="button"
            onClick={shell.stop}
            className="flex items-center gap-1 px-2.5 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded text-xs font-medium flex-shrink-0"
            title="Stop Shell Execution (Ctrl+C)"
          >
            <Square className="h-3.5 w-3.5" />
            <span>Stop</span>
          </button>
        )}
      </div>
    </div>
  );
}
