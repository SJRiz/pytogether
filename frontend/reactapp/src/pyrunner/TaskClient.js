import MyPyodideWorker from "./Worker.js?worker";
import { makeChannel } from "sync-message";
import * as Comlink from "comlink";
import { PyodideClient } from "pyodide-worker-runner";
import { createUiChannel } from "./uiChannel.js";

const channel = makeChannel({ serviceWorker: { scope: "/" } });

export const taskClient = new PyodideClient(() => new MyPyodideWorker(), channel);
export const uiChannel = createUiChannel();

let currentRunId = null;
let latestUiRunId = null;
let stoppedRunId = null;

export function pushUiEvent(event) {
  if (!currentRunId) return;
  uiChannel.push(currentRunId, event);
}

export function setUiMouseState(x, y, buttons) {
  uiChannel.setMouseState(x, y, buttons);
}

export function stopUiTask() {
  if (currentRunId) {
    stoppedRunId = currentRunId;
    uiChannel.signalStop(currentRunId);
  }
}

export async function runTask(workerMethod, entry, outputCallback, inputCallback, uiCallback) {
  let running = true;
  const runId = typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  currentRunId = runId;
  latestUiRunId = runId;
  stoppedRunId = null;
  uiChannel.reset(runId);

  function wrappedOutputCallback(...args) {
    if (running) {
      outputCallback(...args);
    }
  }

  function wrappedUiCallback(...args) {
    if (latestUiRunId === runId && stoppedRunId !== runId && uiCallback) {
      uiCallback(...args);
    }
  }

  try {
    return await taskClient.call(
      workerMethod,
      entry,
      Comlink.proxy(wrappedOutputCallback),
      Comlink.proxy(inputCallback),
      Comlink.proxy(wrappedUiCallback),
      { sab: uiChannel.sab, runId }
    );
  } catch (e) {
    if (e.type === "InterruptError") {
      return {
        interrupted: true,
        error: null,
        passed: false,
        message_sections: [],
      };
    }
    throw e;
  } finally {
    running = false;
    currentRunId = null;
  }
}

export function runCodeTask(entry, outputCallback, inputCallback, uiCallback) {
  return runTask(
    taskClient.workerProxy.runCode,
    entry,
    outputCallback,
    inputCallback,
    uiCallback
  );
}

export function runShellChunkTask(entry, outputCallback, inputCallback, uiCallback) {
  return runTask(
    taskClient.workerProxy.runShellChunk,
    entry,
    outputCallback,
    inputCallback,
    uiCallback
  );
}

export function getShellStatus(source) {
  return taskClient.workerProxy.shellStatus(source);
}
