/* eslint-disable */
import * as Comlink from 'comlink';
import { loadPyodide } from "pyodide";
import {
  initPyodide,
  makeRunnerCallback,
  pyodideExpose,
  PyodideFatalErrorReloader
} from "pyodide-worker-runner";
import { createWorkerEventReader } from "./uiChannel.js";

import bridgePy from "./shims/_pytogether_bridge.py?raw";
import pygameBridgePy from "./shims/pygame_bridge.py?raw";
import basthonTurtleTransportPy from "./shims/basthon_turtle_transport.py?raw";
import tkinterWebBridgePy from "./shims/tkinter_web_bridge.py?raw";

const PYTHON_RUNNER_WRAPPER = `
from python_runner import PyodideRunner
import importlib
import importlib.util
import traceback
import types
import warnings
import io
import base64
import sys
import inspect
import os
import ast
import asyncio
import builtins
import collections.abc
import time

warnings.filterwarnings(
    "ignore",
    message="FigureCanvasAgg is non-interactive",
    category=UserWarning
)

default_runner = PyodideRunner()

try:
    import matplotlib.pyplot as plt
    import matplotlib.animation as animation
    import colorama

    def fake_init(*args, **kwargs):
        # do absolutely nothing
        return None

    colorama.init = fake_init

    def custom_plt_show(*args, **kwargs):
        fig = plt.gcf()
        
        target_anim = None
        try:
            caller_frame = inspect.currentframe().f_back
            if caller_frame:
                for name, val in caller_frame.f_locals.items():
                    if isinstance(val, animation.Animation) and val._fig == fig:
                        target_anim = val
                        break
        except Exception:
            pass

        buf = io.BytesIO()
        output_format = 'png' # Default fallback

        if target_anim:
            try:
                temp_filename = "/tmp/temp_animation.gif"
                
                writer = animation.PillowWriter(fps=15)
                target_anim.save(temp_filename, writer=writer)
                
                with open(temp_filename, 'rb') as f:
                    buf.write(f.read())
                
                # Clean up the temp file
                if os.path.exists(temp_filename):
                    os.remove(temp_filename)

                output_format = 'gif'
                
            except Exception as e:
                print(f"Animation render failed: {e}")
                # Reset buffer if animation failed
                buf = io.BytesIO() 
                fig.savefig(buf, format='png')
                output_format = 'png'
        else:
            # 3. Standard Static Plot
            fig.savefig(buf, format='png')
            output_format = 'png'

        buf.seek(0)
        image_data = base64.b64encode(buf.read()).decode('utf-8')
        
        default_runner.output(
            "show_image",
            text="",
            data=image_data,
            format=output_format
        )
        
        plt.clf()

    plt.show = custom_plt_show

except ImportError:
    pass

def custom_serialize_traceback(self, exc):
    tb_list = traceback.format_exception(
        type(exc), exc, exc.__traceback__
    )
    user_traceback = [
        line for line in tb_list
        if "python_runner" not in line
        and "<exec>" not in line
        and "/pytogether_shims/" not in line
    ]
    return {
        "text": "".join(user_traceback)
    }

default_runner.serialize_traceback = types.MethodType(custom_serialize_traceback, default_runner)

original_output = default_runner.output

def patched_output(self, *args, **kwargs):
    error_types = ("traceback", "syntax_error")
    if args and args[0] in error_types:
        args = ("internal_error",) + args[1:]
    elif 'type' in kwargs and kwargs['type'] in error_types:
        kwargs['type'] = "internal_error"
    original_output(*args, **kwargs)

default_runner.output = types.MethodType(patched_output, default_runner)

def _has_module(name):
    try:
        return importlib.util.find_spec(name) is not None
    except ModuleNotFoundError:
        return False

def _detect_special_packages(source_code):
    from pyodide.code import find_imports
    needed = []
    try:
        imports = find_imports(source_code)
    except SyntaxError:
        return needed
    if "turtle" in imports and not _has_module("basthon.turtle"):
        needed.append("basthon-turtle")
    if "tkinter" in imports and not _has_module("tkinter_web"):
        needed.append("tkinter-web-backend")
    return needed

def _ensure_gui_bridges():
    if _has_module("pygame"):
        import pygame
        if not getattr(pygame, "_pytogether_patched", False):
            import _pygame_bridge
            _pygame_bridge.install_pygame_bridge()
    if _has_module("basthon.turtle"):
        import basthon_turtle_transport
        basthon_turtle_transport.install_hooks()
    if _has_module("tkinter_web"):
        import tkinter_web_bridge
        tkinter_web_bridge.ensure_installed()

def _reset_shims():
    if "pygame" in sys.modules and getattr(sys.modules["pygame"], "_pytogether_patched", False):
        sys.modules["pygame"]._pytogether_reset()
    if _has_module("basthon.turtle"):
        import basthon_turtle_transport
        basthon_turtle_transport.reset_run()
    if _has_module("tkinter_web"):
        import tkinter_web_bridge
        tkinter_web_bridge.reset_run()

def _flush_shims():
    if _has_module("basthon.turtle"):
        import basthon_turtle_transport
        basthon_turtle_transport.flush_run()
    if _has_module("tkinter_web"):
        import tkinter_web_bridge
        tkinter_web_bridge.flush_run()

_ORIG_ASYNCIO_RUN = asyncio.run
_ORIG_ASYNCIO_SLEEP = asyncio.sleep
_ACTIVE_ASYNC_TASK = None
_USER_CANCELLED = False
_RUN_ACTIVE = False
_PENDING_ASYNCIO_RUNS = []
_ASYNCIO_HOOKS_INSTALLED = False

class _AsyncioAliasCollector(ast.NodeVisitor):
    def __init__(self):
        self.asyncio_aliases = {"asyncio"}
        self.run_aliases = set()

    def visit_FunctionDef(self, node):
        pass

    def visit_AsyncFunctionDef(self, node):
        pass

    def visit_ClassDef(self, node):
        pass

    def visit_Import(self, node):
        for alias in node.names:
            if alias.name == "asyncio":
                self.asyncio_aliases.add(alias.asname or "asyncio")

    def visit_ImportFrom(self, node):
        if node.module == "asyncio":
            for alias in node.names:
                if alias.name == "run":
                    self.run_aliases.add(alias.asname or "run")
                elif alias.name == "*":
                    self.run_aliases.add("run")

class _TopLevelAsyncioRunRewriter(ast.NodeTransformer):
    def __init__(self, asyncio_aliases, run_aliases):
        self.asyncio_aliases = asyncio_aliases
        self.run_aliases = run_aliases
        self.changed = False

    def visit_FunctionDef(self, node):
        return node

    def visit_AsyncFunctionDef(self, node):
        return node

    def visit_ClassDef(self, node):
        return node

    def visit_Lambda(self, node):
        return node

    def visit_GeneratorExp(self, node):
        return node

    def visit_Await(self, node):
        node.value = self.visit(node.value)
        if isinstance(node.value, ast.Await):
            return node.value
        return node

    def visit_Call(self, node):
        self.generic_visit(node)
        is_match = False
        if (
            isinstance(node.func, ast.Attribute)
            and node.func.attr == "run"
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id in self.asyncio_aliases
        ):
            is_match = True
        elif (
            isinstance(node.func, ast.Name)
            and node.func.id in self.run_aliases
        ):
            is_match = True

        if not is_match:
            return node

        self.changed = True
        wrapper_call = ast.Call(
            func=ast.Name(id="__pytogether_run_call__", ctx=ast.Load()),
            args=[node.func] + list(node.args),
            keywords=list(node.keywords),
        )
        ast.copy_location(wrapper_call, node)
        await_node = ast.Await(value=wrapper_call)
        ast.copy_location(await_node, node)
        return await_node

def _maybe_rewrite_asyncio_run(source_code, filename):
    if "asyncio" not in source_code and "run" not in source_code:
        return None
    try:
        tree = ast.parse(source_code, filename=filename, mode="exec")
    except SyntaxError:
        return None
    collector = _AsyncioAliasCollector()
    collector.visit(tree)
    rewriter = _TopLevelAsyncioRunRewriter(
        collector.asyncio_aliases,
        collector.run_aliases,
    )
    new_tree = rewriter.visit(tree)
    if not rewriter.changed:
        return None
    ast.fix_missing_locations(new_tree)
    return compile(
        new_tree,
        filename,
        "exec",
        flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT,
        dont_inherit=True,
    )

async def _pytogether_await_run(main, **kwargs):
    if not asyncio.iscoroutine(main):
        raise ValueError(f"a coroutine was expected, got {main!r}")
    return await main

async def _pytogether_run_call(callee, *args, **kwargs):
    if callee is _patched_asyncio_run or callee is _ORIG_ASYNCIO_RUN:
        return await _pytogether_await_run(*args, **kwargs)
    return callee(*args, **kwargs)

def _patched_asyncio_run(main, **kwargs):
    if _RUN_ACTIVE:
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            running_loop = None
        if running_loop is not None:
            if not asyncio.iscoroutine(main):
                raise ValueError(f"a coroutine was expected, got {main!r}")
            task = asyncio.ensure_future(main)
            _PENDING_ASYNCIO_RUNS.append(task)
            return task
    return _ORIG_ASYNCIO_RUN(main, **kwargs)

async def _pytogether_sleep(*args, **kwargs):
    if _RUN_ACTIVE and default_runner.output_buffer.parts:
        delay = args[0] if args else kwargs.get("delay", 0)
        if delay and delay > 0:
            default_runner.output_buffer.flush()
        elif time.time() - (default_runner.output_buffer.last_time or 0) > 0.05:
            default_runner.output_buffer.flush()
    return await _ORIG_ASYNCIO_SLEEP(*args, **kwargs)

def _install_asyncio_hooks():
    global _ASYNCIO_HOOKS_INSTALLED
    if _ASYNCIO_HOOKS_INSTALLED:
        return
    asyncio.run = _patched_asyncio_run
    asyncio.sleep = _pytogether_sleep
    builtins.__pytogether_run_call__ = _pytogether_run_call
    _ASYNCIO_HOOKS_INSTALLED = True

def _is_stop_requested():
    if _USER_CANCELLED:
        return True
    try:
        import _pytogether_bridge
        b = _pytogether_bridge._get_bridge()
        if b is not None and b.isInterrupted():
            b.clearInterruptBuffer()
            return True
        return False
    except Exception:
        return False

def _cancel_active_task():
    global _USER_CANCELLED
    _USER_CANCELLED = True
    try:
        import _pytogether_bridge
        b = _pytogether_bridge._get_bridge()
        if b is not None:
            b.clearInterruptBuffer()
    except Exception:
        pass
    if _ACTIVE_ASYNC_TASK is not None and not _ACTIVE_ASYNC_TASK.done():
        _ACTIVE_ASYNC_TASK.cancel()
    for t in _PENDING_ASYNCIO_RUNS:
        if not t.done():
            t.cancel()

async def check_entry(entry, callback):
    global _ACTIVE_ASYNC_TASK, _USER_CANCELLED, _RUN_ACTIVE, _PENDING_ASYNCIO_RUNS
    code_to_run = entry.input
    default_runner.set_filename("/main.py")
    default_runner.set_callback(callback)

    _ensure_gui_bridges()
    _reset_shims()
    _install_asyncio_hooks()

    _USER_CANCELLED = False
    _PENDING_ASYNCIO_RUNS = []
    _RUN_ACTIVE = True
    baseline_tasks = set(asyncio.all_tasks())
    current_task = asyncio.current_task()
    if current_task is not None:
        baseline_tasks.add(current_task)

    async def _run_body():
        code_obj = default_runner.pre_run(code_to_run, "exec", top_level_await=True)
        if code_obj is not None:
            rewritten = _maybe_rewrite_asyncio_run(code_to_run, default_runner.filename)
            if rewritten is not None:
                code_obj = rewritten
        with default_runner._execute_context():
            try:
                if code_obj:
                    result = default_runner.execute(code_obj, mode="exec")
                    while isinstance(result, collections.abc.Awaitable):
                        result = await result
                    while _PENDING_ASYNCIO_RUNS:
                        pending_task = _PENDING_ASYNCIO_RUNS.pop(0)
                        await pending_task
                    return result
            except (asyncio.CancelledError, KeyboardInterrupt):
                if not _is_stop_requested():
                    raise
        return None

    _ACTIVE_ASYNC_TASK = asyncio.create_task(_run_body())
    try:
        result = await _ACTIVE_ASYNC_TASK
        if not _is_stop_requested():
            _flush_shims()
        return result
    except (asyncio.CancelledError, KeyboardInterrupt):
        if not _is_stop_requested():
            raise
        return None
    finally:
        _ACTIVE_ASYNC_TASK = None
        _RUN_ACTIVE = False
        sys.settrace(None)
        leftover = [
            t for t in (set(asyncio.all_tasks()) - baseline_tasks)
            if not t.done()
        ]
        for t in leftover:
            t.cancel()
        if leftover:
            try:
                await asyncio.wait(leftover, timeout=0.1)
            except Exception:
                pass
        _PENDING_ASYNCIO_RUNS = []
`;

function installShims(pyodide) {
  pyodide.FS.mkdirTree("/pytogether_shims");
  pyodide.FS.writeFile("/pytogether_shims/_pytogether_bridge.py", bridgePy);
  pyodide.FS.writeFile("/pytogether_shims/_pygame_bridge.py", pygameBridgePy);
  pyodide.FS.writeFile("/pytogether_shims/basthon_turtle_transport.py", basthonTurtleTransportPy);
  pyodide.FS.writeFile("/pytogether_shims/tkinter_web_bridge.py", tkinterWebBridgePy);

  pyodide.runPython(`
    import sys, importlib
    if "/pytogether_shims" not in sys.path:
        sys.path.insert(0, "/pytogether_shims")
    importlib.invalidate_caches()
  `);
}

let frameCanvas = null;
let frameCtx = null;
let frameImageData = null;

function createBridgeForRun(extras, uiCallback, uiMeta) {
  const reader = createWorkerEventReader(
    uiMeta?.sab || null,
    uiMeta?.runId || null,
    extras.interruptBuffer || null
  );
  const pendingUi = new Set();

  const enqueueUi = (payload, transferables) => {
    if (!uiCallback) return;
    const msg = transferables ? Comlink.transfer(payload, transferables) : payload;
    try {
      const p = Promise.resolve(uiCallback(msg))
        .catch(() => {})
        .finally(() => pendingUi.delete(p));
      pendingUi.add(p);
    } catch (err) {
      console.error("Failed to dispatch UI callback:", err);
    }
  };

  let interruptedSeen = false;

  return {
    flushUi() {
      return Promise.all([...pendingUi]);
    },
    isInterrupted() {
      if (interruptedSeen) return true;
      if (reader.isInterrupted()) {
        interruptedSeen = true;
        return true;
      }
      return false;
    },
    clearInterruptBuffer() {
      if (extras.interruptBuffer) {
        extras.interruptBuffer[0] = 0;
      }
    },
    pollEvents(waitMs) {
      const events = reader.pollEvents(waitMs, (ms) => extras.syncSleep(ms));
      return JSON.stringify(events);
    },
    getMouseState() {
      const state = reader.getMouseState();
      return state ? JSON.stringify(state) : "";
    },
    sleepMs(ms) {
      if (ms <= 0) return;
      if (uiMeta?.sab) {
        reader.sleep(ms);
        return;
      }
      extras.syncSleep(ms);
    },
    sendUi(jsonStr) {
      if (!uiCallback) return;
      try {
        enqueueUi(JSON.parse(jsonStr));
      } catch (err) {
        console.error("Failed to send UI payload:", err);
      }
    },
    sendFrame(width, height, pyBytesProxy) {
      if (!uiCallback) {
        if (typeof pyBytesProxy?.destroy === "function") pyBytesProxy.destroy();
        return;
      }
      let bufView = null;
      try {
        bufView = pyBytesProxy.getBuffer("u8clamped");
        if (typeof OffscreenCanvas !== "undefined") {
          if (!frameCanvas || frameCanvas.width !== width || frameCanvas.height !== height) {
            frameCanvas = new OffscreenCanvas(width, height);
            frameCtx = frameCanvas.getContext("2d");
            frameImageData = frameCtx.createImageData(width, height);
          }
          frameImageData.data.set(bufView.data);
          frameCtx.putImageData(frameImageData, 0, 0);
          const bitmap = frameCanvas.transferToImageBitmap();
          enqueueUi({ kind: "pygame_frame", width, height, bitmap }, [bitmap]);
        } else {
          const copy = new Uint8Array(bufView.data.length);
          copy.set(bufView.data);
          enqueueUi({ kind: "pygame_frame_rgba", width, height, buffer: copy.buffer }, [copy.buffer]);
        }
      } finally {
        if (bufView) bufView.release();
        if (typeof pyBytesProxy?.destroy === "function") pyBytesProxy.destroy();
      }
    },
  };
}

const reloader = new PyodideFatalErrorReloader(async () => {
  console.log("Loading Pyodide from jsDelivr CDN...");
  const pyodide = await loadPyodide({
    indexURL: "https://cdn.jsdelivr.net/pyodide/v0.29.0/full/"
  });

  await initPyodide(pyodide);

  console.log("Loading micropip...");
  await pyodide.loadPackage("micropip");
  const micropip = pyodide.pyimport("micropip");

  console.log("Installing python_runner...");
  await micropip.install("python_runner");

  console.log("Installing colorama...");
  await micropip.install("colorama");

  console.log("Installing matplotlib...");
  await micropip.install("matplotlib");

  console.log("Installing Pillow for GIF support...");
  await micropip.install("Pillow");

  console.log("Setting Matplotlib backend to 'Agg'...");
  pyodide.runPython(`
    import matplotlib
    matplotlib.use('Agg')
  `);

  console.log("Installing pandas...");
  await micropip.install("pandas");

  console.log("Installing scipy...");
  await micropip.install("scipy");

  console.log("Installing numpy...");
  await micropip.install("numpy");

  console.log("Installing pyodide-http...");
  await micropip.install("pyodide-http");

  pyodide.runPython(`
    import pyodide_http
    pyodide_http.patch_all()
  `);

  installShims(pyodide);
  pyodide.runPython(PYTHON_RUNNER_WRAPPER);

  console.log("Installation complete.");
  return pyodide;
});

async function init() {
  await reloader.withPyodide(async () => {
    console.log("Pyodide worker initialized.");
  });
}

const runCode = pyodideExpose(
  async function (extras, entry, outputCallback, inputCallback, uiCallback, uiMeta) {
    let outputPromise = Promise.resolve();
    const callback = makeRunnerCallback(extras, {
      input: () => inputCallback(),
      output: (parts) => {
        const next = Promise.resolve(outputCallback(parts));
        outputPromise = Promise.all([outputPromise, next]);
      },
    });

    globalThis.__pytogetherBridge = createBridgeForRun(extras, uiCallback, uiMeta);

    return await reloader.withPyodide(async (pyodide) => {
      if (extras.interruptBuffer) {
        pyodide.setInterruptBuffer(extras.interruptBuffer);
      }

      const detectSpecial = pyodide.globals.get("_detect_special_packages");
      const specialPkgsProxy = detectSpecial(entry.input);
      const specialPkgs = specialPkgsProxy?.toJs ? specialPkgsProxy.toJs() : [];
      if (typeof specialPkgsProxy?.destroy === "function") specialPkgsProxy.destroy();

      if (specialPkgs.length > 0) {
        const micropip = pyodide.pyimport("micropip");
        try {
          for (const pkg of specialPkgs) {
            outputCallback([{ type: "system", text: `Installing ${pkg} (first run only)...` }]);
            await micropip.install(pkg);
          }
          pyodide.runPython("import importlib; importlib.invalidate_caches()");
        } finally {
          if (typeof micropip?.destroy === "function") micropip.destroy();
        }
      }

      const ensureGuiBridges = pyodide.globals.get("_ensure_gui_bridges");
      ensureGuiBridges();

      const pyodide_worker_runner = pyodide.pyimport("pyodide_worker_runner");
      try {
        await pyodide_worker_runner.install_imports(
          entry.input,
          (eventType, data) => {
            if (eventType === "loading_one") {
              const pkg = typeof data?.get === "function" ? data.get("package") : data?.package;
              if (pkg === "pygame-ce") {
                outputCallback([{ type: "system", text: "Installing pygame-ce (first run only)..." }]);
              }
            }
          }
        );
      } catch (e) {
        console.error("Failed to install imports:", e);
      }

      const check_entry = pyodide.globals.get("check_entry");
      const cancel_active_task = pyodide.globals.get("_cancel_active_task");
      let cancelSignalled = false;
      const watchdogId = setInterval(() => {
        if (!cancelSignalled && globalThis.__pytogetherBridge.isInterrupted()) {
          cancelSignalled = true;
          globalThis.__pytogetherBridge.clearInterruptBuffer();
          try {
            cancel_active_task();
          } catch (e) {
            console.error("Failed to cancel async task:", e);
          }
        }
      }, 25);

      try {
        const result = await check_entry(entry, callback);
        await outputPromise;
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
        if (typeof cancel_active_task?.destroy === "function") {
          cancel_active_task.destroy();
        }
        if (typeof check_entry?.destroy === "function") {
          check_entry.destroy();
        }
        if (extras.interruptBuffer) {
          pyodide.setInterruptBuffer(undefined);
        }
      }
    });
  }
);

Comlink.expose({ init, runCode });
