import test from "node:test";
import assert from "node:assert/strict";
import {
  createShellState,
  submitLine,
  appendTranscript,
  appendTranscriptBatch,
  historyPrev,
  historyNext,
  cancelBuffer,
  applyTabIndent,
  TRANSCRIPT_CAP,
} from "./shellState.js";
import { createExecutionLock } from "./executionLock.js";
import { classifyPart, appendEntry, extractErrorLine } from "../consoleParts.js";

test("shellState handles complete, incomplete, compound termination, syntax, and blank lines", () => {
  let s = createShellState();

  // Simple complete expression
  let r = submitLine(s, "x = 5", "complete");
  s = r.state;
  assert.equal(r.submit, "x = 5");
  assert.equal(s.busy, true);
  assert.equal(s.transcript.at(-1).text, ">>> x = 5");
  s = { ...s, busy: false };

  // Incomplete def -> ... -> body -> blank line submits with terminator
  r = submitLine(s, "def f():", "incomplete");
  s = r.state;
  assert.equal(r.submit, null);
  assert.equal(s.buffer, "def f():");
  assert.equal(s.transcript.at(-1).text, ">>> def f():");

  r = submitLine(s, "    return 1", "incomplete");
  s = r.state;
  assert.equal(r.submit, null);
  assert.equal(s.buffer, "def f():\n    return 1");
  assert.equal(s.transcript.at(-1).text, "...     return 1");

  r = submitLine(s, "", "complete");
  s = r.state;
  assert.equal(r.submit, "def f():\n    return 1\n\n");
  assert.equal(s.buffer, "");
  s = { ...s, busy: false };

  // Syntax error submits so worker emits traceback
  r = submitLine(s, "x = = 1", "syntax");
  assert.equal(r.submit, "x = = 1");
  s = { ...r.state, busy: false };

  // Blank line with no buffer is a prompt echo no-op
  r = submitLine(s, "", "complete");
  assert.equal(r.submit, null);
  s = r.state;

  // History prev/next with draft preservation
  let h = historyPrev(s, "draft");
  assert.equal(h.line, "x = = 1");
  h = historyPrev(h.state, h.line);
  assert.ok(h.line.startsWith("def f():"));
  assert.equal(h.line, "def f():\n    return 1");
  h = historyNext(h.state);
  assert.equal(h.line, "x = = 1");
  h = historyNext(h.state);
  assert.equal(h.line, "draft");
});

test("shellState keeps buffering blank line when still inside unclosed string/bracket", () => {
  let s = createShellState();
  let r = submitLine(s, 's = """hello', "incomplete");
  s = r.state;
  assert.equal(r.submit, null);

  r = submitLine(s, "", "incomplete");
  s = r.state;
  assert.equal(r.submit, null);
  assert.equal(s.buffer, 's = """hello\n');

  r = submitLine(s, 'world"""', "complete");
  assert.equal(r.submit, 's = """hello\n\nworld"""');
});

test("shellState formats multi-line paste echo and handles transcript cap, waitingForInput, cancelBuffer, and CR coalescing", () => {
  let t = createShellState();
  for (let i = 0; i < TRANSCRIPT_CAP + 50; i++) {
    t = appendTranscript(t, "output", String(i));
  }
  assert.equal(t.transcript.length, TRANSCRIPT_CAP);
  assert.equal(t.transcript[0].text, "50");

  // Batch append with cap
  const b = appendTranscriptBatch(
    createShellState(),
    [
      { type: "output", text: "50%" },
      { type: "output", text: "\r100%" },
    ],
    TRANSCRIPT_CAP
  );
  assert.equal(b.transcript.length, 1);
  assert.equal(b.transcript[0].text, "100%");

  // Multi-line paste formatting
  const pasted = submitLine(createShellState(), "def f():\n    return 1\n", "complete");
  assert.equal(pasted.state.transcript[0].text, ">>> def f():\n...     return 1");

  // waitingForInput routes line as answer, not chunk
  const w = { ...createShellState(), waitingForInput: true, busy: true };
  const wr = submitLine(w, "jawad", "complete");
  assert.equal(wr.answer, "jawad");
  assert.equal(wr.submit, null);

  // cancelBuffer clears incomplete block and appends KeyboardInterrupt
  let c = submitLine(createShellState(), "def f():", "incomplete").state;
  c = cancelBuffer(c);
  assert.equal(c.buffer, "");
  assert.equal(c.transcript.at(-1).text, "KeyboardInterrupt");
});

test("executionLock enforces mutual exclusion between Run and Shell", () => {
  const changes = [];
  const lock = createExecutionLock((owner) => changes.push(owner));

  assert.equal(lock.isLocked(), false);
  assert.equal(lock.tryAcquire("run"), true);
  assert.equal(lock.getOwner(), "run");
  assert.equal(lock.tryAcquire("shell"), false);
  assert.equal(lock.release("shell"), false);
  assert.equal(lock.release("run"), true);
  assert.equal(lock.isLocked(), false);
  assert.equal(lock.tryAcquire("shell"), true);
  assert.equal(lock.tryAcquire("run"), false);
  assert.equal(lock.release("shell"), true);
  assert.deepEqual(changes, ["run", null, "shell", null]);
});

test("consoleParts classifyPart parameterizes SystemExit and input echo, and appendEntry coalesces CR", () => {
  const sysExitPart = { type: "internal_error", text: "SystemExit: 3\n" };
  assert.equal(classifyPart(sysExitPart).kind, "drop");
  assert.deepEqual(classifyPart(sysExitPart, { showSystemExit: true }), {
    kind: "entry",
    type: "error",
    text: "SystemExit: 3\n",
    isProgress: false,
  });

  const inputPart = { type: "input", text: "jawad\n" };
  assert.equal(classifyPart(inputPart).type, "output");
  assert.equal(classifyPart(inputPart, { dropInputEcho: true }).kind, "drop");
  assert.equal(classifyPart(inputPart, { preserveInputType: true }).type, "input");

  assert.equal(
    classifyPart({ type: "stderr", text: "TqdmMonitorWarning: foo" }).kind,
    "drop"
  );
  assert.equal(classifyPart({ type: "stderr", text: "\r50%" }).type, "output");

  let entries = appendEntry([], "10%", "output");
  entries = appendEntry(entries, "\r50%", "output");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].content, "50%");

  assert.equal(
    extractErrorLine('Traceback:\n  File "/main.py", line 12, in <module>\nZeroDivisionError'),
    12
  );
  assert.equal(extractErrorLine('File "<shell>", line 1, in <module>'), null);
});

test("applyTabIndent indents and outdents single-line and multi-line selections cleanly", () => {
  // Single cursor insert at start of line
  assert.deepEqual(applyTabIndent("return 1", 0, 0, { indentSize: 4 }), {
    value: "    return 1",
    selectionStart: 4,
    selectionEnd: 4,
  });

  // Respects 2-space indentSize
  assert.deepEqual(applyTabIndent("pass", 0, 0, { indentSize: 2 }), {
    value: "  pass",
    selectionStart: 2,
    selectionEnd: 2,
  });

  // Shift+Tab outdent single line (exact & partial spaces & end-of-line caret)
  assert.deepEqual(
    applyTabIndent("    return 1", 12, 12, { shiftKey: true, indentSize: 4 }),
    { value: "return 1", selectionStart: 8, selectionEnd: 8 }
  );
  assert.deepEqual(
    applyTabIndent("  return 1", 1, 1, { shiftKey: true, indentSize: 4 }),
    { value: "return 1", selectionStart: 0, selectionEnd: 0 }
  );

  // Multi-line selection Tab indent and Shift+Tab outdent
  const multi = "def f():\nx = 1\nreturn x";
  const indented = applyTabIndent(multi, 9, multi.length, { indentSize: 4 });
  assert.equal(indented.value, "def f():\n    x = 1\n    return x");
  assert.equal(indented.selectionStart, 13);
  assert.equal(indented.selectionEnd, indented.value.length);

  const outdented = applyTabIndent(
    indented.value,
    indented.selectionStart,
    indented.selectionEnd,
    { shiftKey: true, indentSize: 4 }
  );
  assert.deepEqual(outdented, {
    value: multi,
    selectionStart: 9,
    selectionEnd: multi.length,
  });
});
