// Shared worker execution pipeline extracted from Worker.js runCode.
// Both runCode (check_entry) and runShellChunk (check_shell_chunk) run through
// this factory so callback wiring, GUI bridge, auto-import, interrupt watchdog,
// and result conversion stay in one place.

export function makeExecuteInWorker({ reloader, makeRunnerCallback, createBridgeForRun }) {
  return async function executeInWorker(
    pythonEntryName,
    pythonArg,
    sourceForImports,
    extras,
    outputCallback,
    inputCallback,
    uiCallback,
    uiMeta
  ) {
    const pendingOutputs = new Set();
    const callback = makeRunnerCallback(extras, {
      input: () => inputCallback(),
      output: (parts) => {
        const next = Promise.resolve(outputCallback(parts))
          .catch(() => {})
          .finally(() => pendingOutputs.delete(next));
        pendingOutputs.add(next);
      },
    });

    globalThis.__pytogetherBridge = createBridgeForRun(extras, uiCallback, uiMeta);

    return await reloader.withPyodide(async (pyodide) => {
      if (extras.interruptBuffer) {
        pyodide.setInterruptBuffer(extras.interruptBuffer);
      }

      try {
        await installImportsForSource(pyodide, sourceForImports, outputCallback);

        const entryFn = pyodide.globals.get(pythonEntryName);
        const cancelActiveTask = pyodide.globals.get("_cancel_active_task");
        let cancelSignalled = false;
        const watchdogId = setInterval(() => {
          if (!cancelSignalled && globalThis.__pytogetherBridge.isInterrupted()) {
            cancelSignalled = true;
            globalThis.__pytogetherBridge.clearInterruptBuffer();
            try {
              cancelActiveTask();
            } catch (e) {
              console.error("Failed to cancel async task:", e);
            }
          }
        }, 25);

        try {
          const result = await entryFn(pythonArg, callback);
          await Promise.all([...pendingOutputs]);
          await globalThis.__pytogetherBridge.flushUi();
          if (result && typeof result.toJs === "function") {
            const converted = result.toJs({ dict_converter: Object.fromEntries });
            if (typeof result.destroy === "function") {
              result.destroy();
            }
            return converted;
          }
          return result;
        } finally {
          clearInterval(watchdogId);
          if (typeof cancelActiveTask?.destroy === "function") {
            cancelActiveTask.destroy();
          }
          if (typeof entryFn?.destroy === "function") {
            entryFn.destroy();
          }
        }
      } finally {
        if (extras.interruptBuffer) {
          pyodide.setInterruptBuffer(undefined);
        }
      }
    });
  };
}

async function installImportsForSource(pyodide, source, outputCallback) {
  if (!source || !/\bimport\b/.test(source)) {
    return;
  }

  const detectSpecial = pyodide.globals.get("_detect_special_packages");
  let specialPkgs = [];
  try {
    const specialPkgsProxy = detectSpecial(source);
    specialPkgs = specialPkgsProxy?.toJs ? specialPkgsProxy.toJs() : [];
    if (typeof specialPkgsProxy?.destroy === "function") {
      specialPkgsProxy.destroy();
    }
  } finally {
    if (typeof detectSpecial?.destroy === "function") {
      detectSpecial.destroy();
    }
  }

  if (specialPkgs.length > 0) {
    const micropip = pyodide.pyimport("micropip");
    try {
      for (const pkg of specialPkgs) {
        outputCallback([{ type: "system", text: `Installing ${pkg} (first run only)...` }]);
        await micropip.install(pkg);
      }
      pyodide.runPython("import importlib; importlib.invalidate_caches()");
    } finally {
      if (typeof micropip?.destroy === "function") {
        micropip.destroy();
      }
    }
  }

  const ensureGuiBridges = pyodide.globals.get("_ensure_gui_bridges");
  try {
    ensureGuiBridges();
  } finally {
    if (typeof ensureGuiBridges?.destroy === "function") {
      ensureGuiBridges.destroy();
    }
  }

  const pyodideWorkerRunner = pyodide.pyimport("pyodide_worker_runner");
  try {
    await pyodideWorkerRunner.install_imports(source, (eventType, data) => {
      if (eventType === "loading_one") {
        const pkg = typeof data?.get === "function" ? data.get("package") : data?.package;
        if (pkg === "pygame-ce") {
          outputCallback([{ type: "system", text: "Installing pygame-ce (first run only)..." }]);
        }
      }
    });
  } catch (e) {
    console.error("Failed to install imports:", e);
  } finally {
    if (typeof pyodideWorkerRunner?.destroy === "function") {
      pyodideWorkerRunner.destroy();
    }
  }
}
