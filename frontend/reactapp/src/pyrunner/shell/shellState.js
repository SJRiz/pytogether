// Pure shell UI state machine — no React, unit-testable in Node.
// Decoupled from Console: Console owns consoleOutput; Shell owns this.
export const TRANSCRIPT_CAP = 500;
export const HISTORY_CAP = 200;
export const EOF_SENTINEL = "\x04__PYTOGETHER_EOF__";

export function createShellState() {
  return {
    transcript: [], // { id, type: 'shell_input'|'output'|'error'|'system'|'input_prompt'|'input', text }
    buffer: "", // incomplete multi-line block being accumulated
    history: [],
    historyIndex: null, // null = editing fresh line
    draft: "",
    busy: false, // chunk currently executing
    waitingForInput: false, // input() inside chunk; input bar acts as answer field
  };
}

let nextId = 1;

function appendOne(transcript, type, rawText, cap) {
  const text = rawText ?? "";
  const stripped = text.replace(/^\r+/, "");
  const entry = { id: nextId++, type, text: stripped };

  let next;
  if (text.startsWith("\r") && stripped.trim() !== "" && transcript.length > 0) {
    const last = transcript[transcript.length - 1];
    if (!last.text.endsWith("\n") && last.type === type) {
      next = [...transcript.slice(0, -1), { ...last, text: stripped }];
    } else {
      next = [...transcript, entry];
    }
  } else {
    next = [...transcript, entry];
  }

  return next.length > cap ? next.slice(-cap) : next;
}

export function appendTranscript(state, type, text, cap = TRANSCRIPT_CAP) {
  return {
    ...state,
    transcript: appendOne(state.transcript, type, text, cap),
  };
}

export function appendTranscriptBatch(state, items, cap = TRANSCRIPT_CAP) {
  if (!items || items.length === 0) return state;
  let transcript = state.transcript;
  for (const item of items) {
    transcript = appendOne(transcript, item.type, item.text, cap);
  }
  return { ...state, transcript };
}

function formatPromptEcho(line, isContinuation) {
  const normalized = line.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines
    .map((l, idx) => (idx === 0 && !isContinuation ? ">>> " : "... ") + l)
    .join("\n");
}

// status: 'complete' | 'incomplete' | 'syntax' from worker shellStatus().
// Returns { state, submit: string | null, answer?: string }.
// Blank line terminates a buffered compound block (unless still inside an
// unclosed string/bracket where status remains 'incomplete').
export function submitLine(state, line, status) {
  if (state.waitingForInput) {
    return { state, submit: null, answer: line };
  }
  const normalizedLine = line.replace(/\r\n/g, "\n");
  const candidate = state.buffer ? state.buffer + "\n" + normalizedLine : normalizedLine;

  if (state.buffer && normalizedLine.trim() === "" && status !== "incomplete") {
    return finish(state, candidate + "\n");
  }
  if (!state.buffer && normalizedLine.trim() === "") {
    return {
      state: appendTranscript(state, "shell_input", ">>> "),
      submit: null,
    };
  }
  if (status === "incomplete") {
    return {
      state: appendTranscript(
        { ...state, buffer: candidate },
        "shell_input",
        formatPromptEcho(normalizedLine, Boolean(state.buffer))
      ),
      submit: null,
    };
  }
  // complete or syntax (syntax still executes so worker emits the traceback)
  const withEcho = appendTranscript(
    state,
    "shell_input",
    formatPromptEcho(normalizedLine, Boolean(state.buffer))
  );
  return finish(withEcho, candidate);
}

function finish(state, source) {
  const historyEntry = source.replace(/\n+$/, "");
  const history = historyEntry.trim()
    ? [...state.history, historyEntry].slice(-HISTORY_CAP)
    : state.history;
  return {
    state: {
      ...state,
      buffer: "",
      history,
      historyIndex: null,
      draft: "",
      busy: true,
    },
    submit: source,
  };
}

export function historyPrev(state, currentLine) {
  if (!state.history.length) return { state, line: currentLine };
  const idx =
    state.historyIndex === null
      ? state.history.length - 1
      : Math.max(0, state.historyIndex - 1);
  return {
    state: {
      ...state,
      historyIndex: idx,
      draft: state.historyIndex === null ? currentLine : state.draft,
    },
    line: state.history[idx],
  };
}

export function historyNext(state) {
  if (state.historyIndex === null) return { state, line: null };
  const idx = state.historyIndex + 1;
  if (idx >= state.history.length) {
    return { state: { ...state, historyIndex: null }, line: state.draft };
  }
  return { state: { ...state, historyIndex: idx }, line: state.history[idx] };
}

// Ctrl+C while buffering cancels the incomplete block (IDLE behaviour).
export function cancelBuffer(state) {
  return appendTranscript(
    { ...state, buffer: "", historyIndex: null, draft: "" },
    "system",
    "KeyboardInterrupt"
  );
}

// Pure Tab / Shift+Tab indentation helper for the shell textarea.
// Indents at cursor (or all lines in a multi-line selection) by `indentSize`
// spaces, and outdents current/selected lines on Shift+Tab.
export function applyTabIndent(
  value,
  selectionStart,
  selectionEnd,
  { shiftKey = false, indentSize = 4 } = {}
) {
  const indent = " ".repeat(indentSize);
  const start = selectionStart ?? 0;
  const end = selectionEnd ?? start;
  const selected = value.slice(start, end);

  if (!shiftKey && !selected.includes("\n")) {
    const nextValue = value.slice(0, start) + indent + value.slice(end);
    const nextPos = start + indent.length;
    return { value: nextValue, selectionStart: nextPos, selectionEnd: nextPos };
  }

  const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
  const effectiveEnd = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const lineEndIdx = value.indexOf("\n", effectiveEnd);
  const lineEnd = lineEndIdx === -1 ? value.length : lineEndIdx;
  const lines = value.slice(lineStart, lineEnd).split("\n");

  if (!shiftKey) {
    const indented = lines.map((l) => indent + l);
    const nextValue =
      value.slice(0, lineStart) + indented.join("\n") + value.slice(lineEnd);
    return {
      value: nextValue,
      selectionStart: start + indent.length,
      selectionEnd: end + indent.length * lines.length,
    };
  }

  let firstRemoved = 0;
  let totalRemoved = 0;
  const outdented = lines.map((l, idx) => {
    let removed = 0;
    if (l.startsWith("\t")) {
      removed = 1;
    } else {
      const leadingSpaces = l.match(/^ */)[0].length;
      removed = Math.min(leadingSpaces, indentSize);
    }
    if (idx === 0) firstRemoved = removed;
    totalRemoved += removed;
    return l.slice(removed);
  });

  const nextValue =
    value.slice(0, lineStart) + outdented.join("\n") + value.slice(lineEnd);
  const nextStart = Math.max(lineStart, start - firstRemoved);
  const nextEnd = Math.max(nextStart, end - totalRemoved);
  return { value: nextValue, selectionStart: nextStart, selectionEnd: nextEnd };
}
