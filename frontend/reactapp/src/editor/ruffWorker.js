import init, { Workspace, PositionEncoding } from "@astral-sh/ruff-wasm-web";
import ruffWasmUrl from "@astral-sh/ruff-wasm-web/ruff_wasm_bg.wasm?url";

let initPromise = null;
const workspaces = new Map();

async function ensureRuffReady() {
  if (!initPromise) {
    initPromise = init({ module_or_path: ruffWasmUrl }).catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
}

function getWorkspace(indentWidth = 4) {
  const width = indentWidth === 2 ? 2 : 4;
  if (!workspaces.has(width)) {
    const ws = new Workspace(
      {
        "indent-width": width,
        lint: {
          select: ["E4", "E7", "E9", "F"],
        },
        format: {
          "indent-style": "space",
        },
      },
      PositionEncoding.Utf16
    );
    workspaces.set(width, ws);
  }
  return workspaces.get(width);
}

self.onmessage = async (event) => {
  const { id, type, code, indentWidth = 4 } = event.data || {};
  try {
    await ensureRuffReady();
    const ws = getWorkspace(indentWidth);

    if (type === "lint") {
      const diagnostics = ws.check(code || "");
      self.postMessage({ id, ok: true, diagnostics });
    } else if (type === "format") {
      const formatted = ws.format(code || "");
      self.postMessage({ id, ok: true, formatted });
    } else {
      self.postMessage({ id, ok: false, error: `Unknown message type: ${type}` });
    }
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
