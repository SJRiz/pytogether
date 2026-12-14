import { linter, lintGutter } from "@codemirror/lint";

let workerInstance = null;
let requestCounter = 0;
const pendingRequests = new Map();

function getRuffWorker() {
  if (!workerInstance) {
    workerInstance = new Worker(new URL("./ruffWorker.js", import.meta.url), {
      type: "module",
    });

    workerInstance.onmessage = (event) => {
      const { id, ok, diagnostics, formatted, error } = event.data || {};
      const pending = pendingRequests.get(id);
      if (!pending) return;
      pendingRequests.delete(id);

      if (ok) {
        pending.resolve({ diagnostics, formatted });
      } else {
        pending.reject(new Error(error || "Ruff worker error"));
      }
    };

    workerInstance.onerror = (err) => {
      for (const [, pending] of pendingRequests) {
        pending.reject(new Error(err?.message || "Ruff worker failed"));
      }
      pendingRequests.clear();
      workerInstance = null;
    };
  }
  return workerInstance;
}

function sendWorkerRequest(type, code, indentWidth = 4) {
  return new Promise((resolve, reject) => {
    const id = ++requestCounter;
    pendingRequests.set(id, { resolve, reject });
    getRuffWorker().postMessage({ id, type, code, indentWidth });
  });
}

function locationToOffset(doc, loc) {
  if (!loc) return 0;
  const lineNumber = Math.max(1, Math.min(loc.row || 1, doc.lines));
  const line = doc.line(lineNumber);
  const colOffset = Math.max(0, (loc.column || 1) - 1);
  return Math.min(line.from + colOffset, line.to);
}

function mapSeverity(code) {
  if (!code || code === "invalid-syntax" || code.startsWith("E9") || code === "F821" || code === "F823") {
    return "error";
  }
  return "warning";
}

function mapRuffDiagnostics(doc, rawDiagnostics) {
  if (!Array.isArray(rawDiagnostics)) return [];

  return rawDiagnostics.map((d) => {
    const from = locationToOffset(doc, d.start_location);
    let to = locationToOffset(doc, d.end_location);
    if (to < from) to = from;
    if (to === from && from < doc.length) {
      to = from + 1;
    }

    const label = d.code && d.code !== "invalid-syntax" ? `[${d.code}] ` : "";
    return {
      from,
      to,
      severity: mapSeverity(d.code),
      source: "ruff",
      message: `${label}${d.message}`,
    };
  });
}

/**
 * Returns a CodeMirror lint extension array backed by Ruff WASM.
 */
export function createPythonLinter(getIndentSize = () => 4) {
  const ruffLintSource = async (view) => {
    const doc = view.state.doc;
    const code = doc.toString();
    if (!code.trim()) return [];

    try {
      const { diagnostics } = await sendWorkerRequest("lint", code, getIndentSize());
      // Discard stale results if document changed while linting
      if (view.state.doc.toString() !== code) {
        return [];
      }
      return mapRuffDiagnostics(doc, diagnostics);
    } catch (err) {
      console.error("Python linter error:", err);
      return [];
    }
  };

  return [linter(ruffLintSource, { delay: 500 }), lintGutter()];
}

/**
 * Formats Python source code using Ruff WASM with the specified indent width.
 */
export async function formatPythonCode(code, indentWidth = 4) {
  const { formatted } = await sendWorkerRequest("format", code, indentWidth);
  return formatted;
}
