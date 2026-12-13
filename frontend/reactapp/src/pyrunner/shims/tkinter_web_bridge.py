"""Pyodide Web Worker bridge for tkinter-web-backend."""

import base64
import functools
import sys
import time
import _pytogether_bridge as _bridge

_TKWEB_EXTRA_CSS = """
/* PyTogether desktop & resize handle overrides */
html.embedded, html.embedded body {
  width: 100% !important;
  height: 100% !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow: auto !important;
}
html.embedded #desktop {
  min-width: 100% !important;
  min-height: 100% !important;
}
html.embedded .tkw-input {
  top: 0;
  left: 0;
}
.tkw-window {
  min-width: 100px;
  min-height: 70px;
}
.tkw-resize.e {
  top: 32px;
  right: -3px;
  bottom: 16px;
  width: 10px;
}
.tkw-resize.s {
  left: 10px;
  right: 16px;
  bottom: -3px;
  height: 10px;
}
.tkw-resize.se {
  right: 0;
  bottom: 0;
  width: 16px;
  height: 16px;
  border-bottom-right-radius: 9px;
  background: linear-gradient(
    135deg,
    transparent 42%,
    rgba(100, 116, 139, 0.5) 42%,
    rgba(100, 116, 139, 0.5) 52%,
    transparent 52%,
    transparent 68%,
    rgba(100, 116, 139, 0.75) 68%,
    rgba(100, 116, 139, 0.75) 78%,
    transparent 78%
  );
}
.tkw-resize.e:hover {
  background: rgba(59, 130, 246, 0.28);
}
.tkw-resize.s:hover {
  background: rgba(59, 130, 246, 0.28);
}
.tkw-resize.se:hover {
  background: linear-gradient(
    135deg,
    transparent 42%,
    rgba(59, 130, 246, 0.85) 42%,
    rgba(59, 130, 246, 0.85) 52%,
    transparent 52%,
    transparent 68%,
    rgba(59, 130, 246, 0.95) 68%,
    rgba(59, 130, 246, 0.95) 78%,
    transparent 78%
  );
}
"""

_TKWEB_EXTRA_JS = """
// PyTogether enhancements: accessible resize grips, fit-to-pane, titlebar dblclick toggle
(function () {
  const desk = document.getElementById("desktop");
  const labelHandles = (root) => {
    if (!root || !root.querySelectorAll) return;
    for (const r of root.querySelectorAll(".tkw-resize")) {
      if (r.dataset.pytogWired) continue;
      r.dataset.pytogWired = "1";
      const dir = r.classList.contains("se")
        ? "corner"
        : r.classList.contains("e")
          ? "right edge"
          : "bottom edge";
      r.title = `Drag ${dir} to resize window`;
      r.setAttribute("aria-label", `Resize window (${dir})`);
    }
  };
  if (desk) {
    labelHandles(desk);
    new MutationObserver(() => labelHandles(desk)).observe(desk, { childList: true, subtree: true });
  }

  function findTargetWin() {
    if (!window.tkweb || !window.tkweb.apps) return null;
    let best = null;
    for (const app of window.tkweb.apps.values()) {
      for (const win of app.windows.values()) {
        if (!win.desc || win.desc.overrideredirect || win.desc.menu) continue;
        if (win.el.classList.contains("withdrawn") || win.el.classList.contains("iconic")) continue;
        best = win;
        if (win.el.classList.contains("active")) return win;
      }
    }
    return best;
  }

  function fitWinToPane(win, toggle) {
    if (!win || !win.desc) return;
    const resizable = win.desc.resizable || [true, true];
    const offset = win.frameOffset();
    const deskW = document.documentElement.clientWidth || window.innerWidth;
    const deskH = document.documentElement.clientHeight || window.innerHeight;
    const targetW = Math.max(120, deskW - 14);
    const targetH = Math.max(80, deskH - offset - 14);
    const prev = win.desc._pytogPrevGeom;
    if (
      toggle &&
      prev &&
      Math.abs(win.w - targetW) <= 4 &&
      Math.abs(win.h - targetH) <= 4
    ) {
      win.desc._pytogPrevGeom = null;
      win.desc.x = prev.x;
      win.desc.y = prev.y;
      win.place();
      window.tkweb.send({ t: "wm", app: win.app.id, win: win.path, op: "move", x: prev.x, y: prev.y });
      window.tkweb.send({
        t: "wm",
        app: win.app.id,
        win: win.path,
        op: "resize",
        w: resizable[0] ? Math.round(prev.w) : win.w,
        h: resizable[1] ? Math.round(prev.h) : win.h,
      });
      return;
    }
    if (!win.desc._pytogPrevGeom) {
      win.desc._pytogPrevGeom = { x: win.desc.x, y: win.desc.y, w: win.w, h: win.h };
    }
    win.desc.x = 4;
    win.desc.y = offset + 4;
    win.place();
    window.tkweb.send({ t: "wm", app: win.app.id, win: win.path, op: "move", x: win.desc.x, y: win.desc.y });
    window.tkweb.send({
      t: "wm",
      app: win.app.id,
      win: win.path,
      op: "resize",
      w: resizable[0] ? Math.round(targetW) : win.w,
      h: resizable[1] ? Math.round(targetH) : win.h,
    });
  }

  document.addEventListener("dblclick", (e) => {
    const bar = e.target && e.target.closest ? e.target.closest(".tkw-titlebar") : null;
    if (!bar || (e.target.closest && e.target.closest(".tkw-btn"))) return;
    const winEl = bar.closest(".tkw-window");
    if (!winEl || !window.tkweb || !window.tkweb.apps) return;
    for (const app of window.tkweb.apps.values()) {
      for (const win of app.windows.values()) {
        if (win.el === winEl) {
          fitWinToPane(win, true);
          return;
        }
      }
    }
  });

  window.addEventListener("message", (e) => {
    if (e.data && e.data.source === "pytogether-tkweb" && e.data.type === "fit") {
      fitWinToPane(findTargetWin(), false);
    }
  });
})();
"""


@functools.cache
def _get_embedded_html():
    from tkinter_web.page import embedded_page

    html = embedded_page()
    html = html.replace(
        'send({ t: "hello", screen: [1024, 768] });',
        'send({ t: "hello", screen: [Math.max(window.innerWidth, 160), Math.max(window.innerHeight, 120)] });',
        1,
    )
    html = html.replace(
        "return [Math.max(window.innerWidth, 320), Math.max(window.innerHeight, 240)];",
        "return [Math.max(window.innerWidth, 160), Math.max(window.innerHeight, 120)];",
        1,
    )
    html = html.replace("</style>", f"{_TKWEB_EXTRA_CSS}\n</style>", 1)
    idx = html.rfind("</script>")
    if idx != -1:
        html = html[:idx] + f"\n{_TKWEB_EXTRA_JS}\n" + html[idx:]
    return html


def _make_transport_and_app():
    from tkinter_web import app as _app_module
    from tkinter_web.app import Application
    from tkinter_web.page import font_file
    from tkinter_web.tk.input import Input
    from tkinter_web.tk.interp import Interp
    from tkinter_web.tk.tcl import TclError
    from tkinter_web.transport.base import Transport

    class _PyTogetherTransport(Transport):
        def __init__(self):
            super().__init__()
            self.open_cids = set()

        def open(self, cid):
            self.open_cids.add(cid)
            _bridge.send_ui({
                "kind": "tkweb_open",
                "cid": cid,
                "html": _get_embedded_html(),
            })

        def close(self, cid):
            self.open_cids.discard(cid)

        def send_font(self, cid, face):
            path = font_file(face)
            if path is None:
                return
            data = base64.b64encode(path.read_bytes()).decode("ascii")
            self.send(cid, {"t": "font", "face": face, "data": data})

        def send(self, cid, message):
            _bridge.send_ui({
                "kind": "tkweb_send",
                "cid": cid,
                "message": message,
            })

        def broadcast(self, message):
            cid = message.get("app")
            if cid is not None:
                self.send(cid, message)
                return
            for active_cid in list(self.open_cids):
                self.send(active_cid, message)

        def client_count(self):
            return len(self.open_cids)

    class _PyTogetherTkApp(Application):
        def __init__(self):
            super().__init__(transport=_PyTogetherTransport())
            self.screen = (1024, 768)
            self.ready = True
            self.waited = True
            self._deferred_deadline = None
            self._deferred_fn = None

        def start(self):
            if self.started:
                return
            self.started = True
            self.transport.on_message = self._on_transport_message

        def _on_transport_message(self, cid, msg):
            self.handle(cid, msg)

        def _call_later(self, delay, func):
            self._deferred_deadline = time.monotonic() + max(0.0, float(delay))
            self._deferred_fn = func
            return func

        def _run_deferred(self):
            if self._deferred_fn is not None and time.monotonic() >= self._deferred_deadline:
                fn = self._deferred_fn
                self._deferred_fn = None
                self._deferred_deadline = None
                fn()

        def new_interp(self, class_name, app_name):
            self.start()
            interp = Interp(class_name=class_name, app_name=app_name, host=self, screen=self.screen)
            interp.embedded = True
            Input(interp)
            self.interps.append(interp)
            self.transport.open(interp.id)
            self.request_flush(interp)
            return interp

        def handle(self, cid, msg):
            if not isinstance(msg, dict):
                return
            t = msg.get("t")
            if t == "hello":
                screen = msg.get("screen")
                if screen:
                    self._set_screen(screen)
                self.flush()
                for interp in self.live_interps():
                    if interp.id == cid:
                        self.transport.send(cid, {
                            "t": "ops",
                            "app": interp.id,
                            "ops": interp.renderer.snapshot(),
                        })
                return
            if t == "font":
                self.transport.send_font(cid, msg.get("face"))
                return
            super().handle(cid, msg)
            if t == "screen":
                self.flush()

        def _pump_once(self, wait_ms=0):
            self._run_deferred()
            events = _bridge.poll_events(wait_ms)
            for ev in events:
                et = ev.get("type")
                if et == "quit":
                    for interp in list(self.live_interps()):
                        if not interp.root.destroyed:
                            interp.input.wm_event({"op": "close", "win": interp.root.path})
                    self.flush()
                    if not self.live_interps():
                        self.quit_flag = True
                elif et == "tkweb_msg":
                    cid = ev.get("cid")
                    msg = ev.get("msg")
                    self.handle(cid, msg)
            self._run_deferred()

        def step(self, block=True):
            self.flush(throttle=True)
            deadline = self.next_deadline()
            wait_ms = 50
            if deadline is not None:
                rem_ms = max(0, int((deadline - time.monotonic()) * 1000))
                wait_ms = min(50, rem_ms)
            if self._deferred_deadline is not None:
                rem_def = max(0, int((self._deferred_deadline - time.monotonic()) * 1000))
                wait_ms = min(wait_ms, rem_def)
            if any(i.idle or i.pending_events for i in self.live_interps()):
                wait_ms = 0
            if not block:
                wait_ms = 0
            self._pump_once(wait_ms=wait_ms)
            self.run_timers()

        def update(self, interp, idletasks=False):
            if not idletasks:
                self._pump_once(0)
                self.run_timers()
            self.flush(throttle=True)

        def sleep(self, interp, ms):
            self.flush()
            _bridge.sleep_ms(ms)

        def wait_until(self, interp, predicate):
            while not predicate():
                if self.quit_flag or interp.deleted:
                    return
                self.step(block=True)

        def mainloop(self, interp, threshold=0):
            self.mainloop_depth += 1
            self.quit_flag = False
            try:
                self.flush()
                while not interp.deleted and not self.quit_flag:
                    self.step(block=True)
            finally:
                self.mainloop_depth -= 1
                self.quit_flag = False
                self.flush()

        def _closed(self, interp):
            super()._closed(interp)
            self.transport.close(interp.id)
            if not self.live_interps():
                _bridge.send_ui({"kind": "tkweb_closed", "cid": interp.id})

    return _app_module, _PyTogetherTkApp


def ensure_installed():
    import tkinter_web
    from tkinter_web import app as _app_module

    if not isinstance(_app_module._app, type) and getattr(_app_module._app, "_pytogether_app", False):
        if not tkinter_web.is_installed():
            tkinter_web.install()
        return

    _, AppCls = _make_transport_and_app()
    app_inst = AppCls()
    app_inst._pytogether_app = True
    _app_module._app = app_inst
    tkinter_web.install()


def reset_run():
    if "tkinter_web" not in sys.modules:
        return
    from tkinter_web import app as _app_module
    _, AppCls = _make_transport_and_app()
    app_inst = AppCls()
    app_inst._pytogether_app = True
    _app_module._app = app_inst
    if "tkinter" in sys.modules:
        sys.modules["tkinter"]._default_root = None


def flush_run():
    if "tkinter_web" not in sys.modules:
        return
    from tkinter_web import app as _app_module
    app_inst = _app_module._app
    if app_inst is not None and app_inst.live_interps():
        app_inst.flush()
