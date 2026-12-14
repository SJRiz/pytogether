"""Pyodide worker transport module imported by basthon.turtle._pyodide."""

import json
from pathlib import Path
import sys
import time
import _pytogether_bridge as _bridge

_event_handler = None
_ui_started = False

_STANDALONE_ENHANCEMENTS = """
    const screenClickButtons = new Set();
    const turtleClickMap = new Map();

    function ensureTurtleClickHandler(id, state) {
      if (state._clickWired) return;
      state._clickWired = true;
      state.node.addEventListener("pointerdown", (event) => {
        const btn = (event.button || 0) + 1;
        const btns = turtleClickMap.get(id);
        if (!btns || !btns.has(btn)) return;
        const [x, y] = pointerPosition(event);
        sendEvent({ type: "event", event: `click_${btn}`, turtle: id, x, y });
      });
    }

    screen.addEventListener("pointerdown", (event) => {
      const btn = (event.button || 0) + 1;
      if (!screenClickButtons.has(btn)) return;
      const [x, y] = pointerPosition(event);
      sendEvent({ type: "event", event: `screenclick_${btn}`, x, y });
    });

    screen.addEventListener("contextmenu", (event) => {
      if (screenClickButtons.has(3)) {
        event.preventDefault();
      }
    });

    resizeScreenToViewport = function () {
      if (!logicalWidth || !logicalHeight) return;
      screen.setAttribute("preserveAspectRatio", "xMidYMid meet");
      screen.setAttribute("viewBox", `0 0 ${logicalWidth} ${logicalHeight}`);
    };
    window.addEventListener("resize", () => resizeScreenToViewport());

    const _baseApply = apply;

    function applyInstantInBatch(command, drawingFrag, writingFrag, flushFrags, dirtyTurtles) {
      if (command.type === "move") {
        const state = turtle(command.turtle);
        if (command.drawing) {
          const line = element("line", {
            x1: command.from[0], y1: command.from[1],
            x2: command.to[0], y2: command.to[1],
            stroke: command.color, "stroke-width": command.width,
            "stroke-linecap": command.width > 2 ? "round" : "butt",
            "data-turtle": command.turtle
          });
          drawingFrag.appendChild(line);
        }
        state.x = command.to[0];
        state.y = command.to[1];
        dirtyTurtles.add(state);
        return true;
      }
      if (command.type === "rotate") {
        const state = turtle(command.turtle);
        state.angle = command.to;
        dirtyTurtles.add(state);
        return true;
      }
      if (command.type === "polygon") {
        const polygon = element("polygon", {
          points: command.points.map(point => point.join(",")).join(" "),
          fill: command.fill === null ? "none" : command.fill,
          stroke: command.outline === null ? "none" : command.outline,
          "stroke-width": command.width,
          "data-turtle": command.turtle
        });
        drawingFrag.appendChild(polygon);
        return true;
      }
      if (command.type === "write") {
        const node = element("text", {
          x: command.position[0], y: command.position[1], fill: command.color,
          "font-family": command.font[0], "font-size": command.font[1],
          "font-style": command.font[2], "text-anchor": command.anchor,
          "data-turtle": command.turtle
        });
        node.textContent = command.text;
        writingFrag.appendChild(node);
        return true;
      }
      if (command.type === "dot") {
        const dot = element("circle", {
          cx: command.position[0], cy: command.position[1],
          r: command.radius, fill: command.color,
          "data-turtle": command.turtle
        });
        drawingFrag.appendChild(dot);
        return true;
      }
      if (command.type === "visibility") {
        const state = turtle(command.turtle);
        state.x = command.x; state.y = command.y; state.angle = command.angle;
        state.node.setAttribute("opacity", command.visible ? 1 : 0);
        dirtyTurtles.add(state);
        return true;
      }
      if (command.type === "pen") {
        const state = turtle(command.turtle);
        state.node.setAttribute("stroke", command.pencolor);
        state.node.setAttribute("fill", command.fillcolor);
        return true;
      }
      if (command.type === "shape") {
        const state = turtle(command.turtle);
        state.stretchWidth = command.stretch_width;
        state.stretchLength = command.stretch_length;
        state.outline = command.outline;
        state.node.setAttribute("stroke-width", state.outline);
        dirtyTurtles.add(state);
        return true;
      }
      if (command.type === "turtle_shape") {
        const state = turtle(command.turtle);
        replaceTurtleShape(state, command.geometry);
        return true;
      }
      if (command.type === "clear") {
        flushFrags();
        for (const layer of [drawing, writing]) {
          for (const node of [...layer.children]) {
            if (node.dataset.turtle === command.turtle) node.remove();
          }
        }
        return true;
      }
      return false;
    }

    apply = async function (command) {
      if (command.type === "batch") {
        const drawingFrag = document.createDocumentFragment();
        const writingFrag = document.createDocumentFragment();
        const dirtyTurtles = new Set();
        const flushFrags = () => {
          if (drawingFrag.hasChildNodes()) drawing.appendChild(drawingFrag);
          if (writingFrag.hasChildNodes()) writing.appendChild(writingFrag);
        };
        for (const sub of command.commands || []) {
          if (!applyInstantInBatch(sub, drawingFrag, writingFrag, flushFrags, dirtyTurtles)) {
            flushFrags();
            for (const st of dirtyTurtles) positionTurtle(st);
            dirtyTurtles.clear();
            await apply(sub);
          }
        }
        flushFrags();
        for (const st of dirtyTurtles) positionTurtle(st);
        return;
      }
      if (command.type === "dot") {
        const dot = element("circle", {
          cx: command.position[0], cy: command.position[1],
          r: command.radius, fill: command.color,
          "data-turtle": command.turtle
        });
        drawing.appendChild(dot);
        return;
      }
      if (command.type === "clearscreen") {
        for (const layer of [drawing, writing]) layer.replaceChildren();
        if (command.background) {
          screen.style.backgroundColor = command.background;
          document.body.style.backgroundColor = command.background;
        }
        if (command.reset) {
          turtleLayer.replaceChildren();
          turtles.clear();
        }
        return;
      }
      if (command.type === "resize") {
        logicalWidth = command.width;
        logicalHeight = command.height;
        translate = command.translate;
        screen.setAttribute("width", command.width);
        screen.setAttribute("height", command.height);
        for (const layer of [drawing, writing, turtleLayer]) {
          layer.setAttribute("transform", `translate(${translate[0]} ${translate[1]})`);
        }
        resizeScreenToViewport();
        return;
      }
      if (command.type === "bind" && command.target === "screen_click") {
        const btn = Number(command.button || 1);
        if (command.enabled) screenClickButtons.add(btn);
        else screenClickButtons.delete(btn);
        return;
      }
      if (command.type === "bind" && command.event === "click") {
        const state = turtle(command.turtle);
        ensureTurtleClickHandler(command.turtle, state);
        let btns = turtleClickMap.get(command.turtle);
        if (!btns) {
          btns = new Set();
          turtleClickMap.set(command.turtle, btns);
        }
        const btn = Number(command.button || 1);
        if (command.enabled) btns.add(btn);
        else btns.delete(btn);
        state.node.style.cursor = btns.size > 0 ? "pointer" : (state.dragEnabled ? "grab" : "default");
        return;
      }
      if (command.type === "init" || command.type === "background") {
        const bg = command.background || command.color;
        if (bg) document.body.style.backgroundColor = bg;
      }
      return _baseApply(command);
    };
"""


def _get_standalone_html():
    import basthon.turtle as bt_mod
    html_path = Path(bt_mod.__file__).with_name("standalone.html")
    html = html_path.read_text(encoding="utf-8")
    # Enable parent postMessage transport inside srcDoc iframe
    target = (
        'const parentTransport = new URLSearchParams(window.location.search)\n'
        '      .get("transport") === "parent";'
    )
    if target in html:
        html = html.replace(target, "const parentTransport = true;", 1)
    else:
        html = html.replace(
            "const parentTransport =",
            "const parentTransport = true; const _unused_pt =",
            1,
        )

    # Replace resizeScreenToViewport BEFORE window.addEventListener("resize", resizeScreenToViewport)
    # binds to it, so shrinking/growing the console always scales the SVG proportionally.
    orig_resize_fn = (
        '    function resizeScreenToViewport() {\n'
        '      const viewportWidth = window.innerWidth;\n'
        '      const viewportHeight = window.innerHeight;\n'
        '      if (!logicalWidth || !logicalHeight || !viewportWidth || !viewportHeight) return;\n'
        '\n'
        '      const x = (logicalWidth - viewportWidth) / 2;\n'
        '      const y = (logicalHeight - viewportHeight) / 2;\n'
        '      screen.setAttribute(\n'
        '        "viewBox", `${x} ${y} ${viewportWidth} ${viewportHeight}`\n'
        '      );\n'
        '    }'
    )
    new_resize_fn = (
        '    function resizeScreenToViewport() {\n'
        '      if (!logicalWidth || !logicalHeight) return;\n'
        '      screen.setAttribute("preserveAspectRatio", "xMidYMid meet");\n'
        '      screen.setAttribute("viewBox", `0 0 ${logicalWidth} ${logicalHeight}`);\n'
        '    }'
    )
    if orig_resize_fn in html:
        html = html.replace(orig_resize_fn, new_resize_fn, 1)

    svg_css = "svg { display: block; width: 100vw; height: 100vh; background: white; }"
    if svg_css in html:
        html = html.replace(
            svg_css,
            "svg { display: block; width: 100%; height: 100%; max-width: 100%; max-height: 100%; background: white; }",
            1,
        )

    close_script = "  </script>\n</body>"
    if close_script in html:
        html = html.replace(
            close_script,
            f"{_STANDALONE_ENHANCEMENTS}\n{close_script}",
            1,
        )
    elif "</script>" in html:
        idx = html.rfind("</script>")
        html = html[:idx] + f"\n{_STANDALONE_ENHANCEMENTS}\n" + html[idx:]
    return html


def reset_transport():
    global _ui_started
    _ui_started = False


def set_event_handler(handler):
    global _event_handler
    _event_handler = handler


def emit(command_json: str):
    global _ui_started
    cmd = json.loads(str(command_json))
    if not _ui_started or cmd.get("type") == "init":
        _ui_started = True
        title = "Basthon Turtle"
        if "basthon.turtle" in sys.modules:
            bt_mod = sys.modules["basthon.turtle"]
            scr = bt_mod.Singleton._instances.get(bt_mod.Screen)
            if scr is not None:
                title = getattr(scr, "_title", None) or title
        _bridge.send_ui({
            "kind": "bt_init",
            "html": _get_standalone_html(),
            "title": title,
            "command": cmd,
        })
        return
    if cmd.get("type") == "title":
        _bridge.send_ui({
            "kind": "bt_title",
            "title": cmd.get("title") or "Basthon Turtle",
        })
        return
    _bridge.send_ui({
        "kind": "bt_command",
        "command": cmd,
    })


def pump_events(wait_ms: int = 0):
    events = _bridge.poll_events(wait_ms)
    for ev in events:
        et = ev.get("type")
        if et == "quit":
            return False
        if et == "bt_event" and _event_handler is not None:
            _event_handler(json.dumps(ev.get("event", {})))
    return True


def _run_due_timers(scr):
    timers = getattr(scr, "_timers", None)
    if not timers:
        return
    now = time.monotonic()
    due = []
    remaining = []
    for item in timers:
        if item[0] <= now:
            due.append(item[1])
        else:
            remaining.append(item)
    scr._timers = remaining
    for fn in due:
        fn()


def wait_for_disconnect(session=None):
    import basthon.turtle as bt_mod

    while True:
        _bridge.check_interrupt()
        scr = bt_mod.Singleton._instances.get(bt_mod.Screen)
        if scr is not None and getattr(scr, "_bye_requested", False):
            break

        wait_ms = 50
        timers = getattr(scr, "_timers", None) if scr is not None else None
        if timers:
            next_dl = min(item[0] for item in timers)
            delta_ms = int((next_dl - time.monotonic()) * 1000)
            wait_ms = max(0, min(50, delta_ms))

        if not pump_events(wait_ms):
            break

        scr = bt_mod.Singleton._instances.get(bt_mod.Screen)
        if scr is not None:
            if getattr(scr, "_bye_requested", False):
                break
            _run_due_timers(scr)
            if not scr._live_event_handlers and not getattr(scr, "_timers", None):
                break


def _init_screen_extra_state(scr):
    scr._tracer_n = 1
    scr._tracer_count = 0
    scr._tracer_buffer = []
    scr._timers = []
    scr._title = "Basthon Turtle"
    scr._bye_requested = False
    scr._saved_animate = None


def _ensure_live_session(scr):
    from basthon.turtle import _notebook, _pyodide, _standalone

    if scr._standalone_session is None:
        scr._standalone_session = _notebook.create_session(
            svg_snapshot=scr._svg_snapshot
        )
        if scr._standalone_session is None:
            if _notebook.is_notebook():
                scr._warn_missing_extra("notebook", "Live notebook rendering")
                return None
            scr._standalone_session = _pyodide.create_session()
        if (
            scr._standalone_session is None
            and sys.platform not in {"emscripten", "wasi"}
        ):
            scr._standalone_session = _standalone.create_session()
            if scr._standalone_session is None:
                scr._warn_missing_extra(
                    "standalone", "The standalone browser window"
                )
    session = scr._standalone_session
    if session is None:
        return None
    set_ev = getattr(session, "set_event_handler", None)
    if set_ev is not None:
        set_ev(scr._handle_live_event)
    if not scr._live_initialized:
        session.emit(scr._live_init_command())
        scr._live_initialized = True
    return session


def install_hooks():
    import importlib.util
    import basthon.turtle as bt_mod
    from basthon.turtle import _pyodide as bt_pyodide

    if importlib.util.find_spec("turtle") is None:
        sys.modules["turtle"] = bt_mod

    if not getattr(bt_pyodide.PyodideSession, "_pytogether_hooked", False):
        bt_pyodide.PyodideSession.wait_for_disconnect = wait_for_disconnect
        bt_pyodide.PyodideSession._pytogether_hooked = True

    if not getattr(bt_mod, "_pytogether_hooked", False):
        Screen = bt_mod.Screen
        Turtle = bt_mod.Turtle

        orig_reset = Screen.reset
        orig_emit_live = Screen._emit_live
        orig_turtle_dot = Turtle.dot
        orig_done = bt_mod.done

        def _reset(self):
            orig_reset(self)
            _init_screen_extra_state(self)

        def _emit_live(self, command):
            if not hasattr(self, "_tracer_n"):
                _init_screen_extra_state(self)
            cmd_type = command.get("type")
            if cmd_type in ("init", "title", "bind", "focus"):
                return orig_emit_live(self, command)

            tracer_n = self._tracer_n
            if tracer_n == 1:
                return orig_emit_live(self, command)

            session = _ensure_live_session(self)
            if session is None:
                return None

            cmd = dict(command)
            if cmd_type in ("move", "rotate"):
                cmd["duration"] = 0
            self._tracer_buffer.append(cmd)

            if tracer_n > 1 and cmd_type in (
                "move", "polygon", "write", "dot",
                "clear", "clearscreen", "background", "visibility",
            ):
                self._tracer_count += 1
                if self._tracer_count >= tracer_n:
                    self._tracer_count = 0
                    self.update()

        def _flush_tracer(self):
            buf = getattr(self, "_tracer_buffer", None)
            if not buf:
                return
            commands = list(buf)
            buf.clear()
            session = _ensure_live_session(self)
            if session is None:
                return
            chunk_size = 2000
            for i in range(0, len(commands), chunk_size):
                chunk = commands[i : i + chunk_size]
                if len(chunk) == 1:
                    session.emit(chunk[0])
                else:
                    session.emit({"type": "batch", "commands": chunk})

        def _tracer(self, n=None, delay=None):
            if not hasattr(self, "_tracer_n"):
                _init_screen_extra_state(self)
            if n is None:
                return self._tracer_n
            if delay is not None:
                self._delayvalue = delay
            n_int = max(0, int(n))
            self._tracer_n = n_int
            self._tracer_count = 0
            if n_int == 0:
                if self._saved_animate is None:
                    self._saved_animate = self._animate
                self._animate = False
            else:
                if self._saved_animate is not None:
                    self._animate = self._saved_animate
                    self._saved_animate = None
                if n_int == 1:
                    self.update()
            return self._tracer_n

        def _update(self):
            _flush_tracer(self)

        def _setup(self, width=None, height=None, startx=None, starty=None):
            def _resolve(val, current, ref):
                if val is None:
                    return current
                if isinstance(val, float) and 0 < val <= 1.0:
                    return max(1, int(round(val * ref)))
                return max(1, int(round(val)))

            new_w = _resolve(width, self.width, 1280)
            new_h = _resolve(height, self.height, 960)
            bt_mod._CFG["canvwidth"] = new_w
            bt_mod._CFG["canvheight"] = new_h
            self.width = new_w
            self.height = new_h
            self.svg_scene.setAttribute("width", self.width)
            self.svg_scene.setAttribute("height", self.height)
            self.svg_scene.setAttribute("viewBox", f"0 0 {self.width} {self.height}")
            if self._mode in ("logo", "standard"):
                self.translate_canvas = (self.width // 2, self.height // 2)
            elif self._mode == "world":
                self.translate_canvas = (self.x_offset, self.height - self.y_offset)
            tr = "translate(%d %d)" % self.translate_canvas
            for layer in (
                self.background_canvas,
                self.canvas,
                self.writing_canvas,
                self.turtle_canvas,
            ):
                layer.setAttribute("transform", tr)
            if getattr(self, "_live_initialized", False):
                self._emit_live({
                    "type": "resize",
                    "width": self.width,
                    "height": self.height,
                    "translate": list(self.translate_canvas),
                })

        def _screensize(self, canvwidth=None, canvheight=None, bg=None):
            if canvwidth is None and canvheight is None and bg is None:
                return (int(self.width), int(self.height))
            if bg is not None:
                self.bgcolor(bg)
            if canvwidth is not None or canvheight is not None:
                self.setup(width=canvwidth, height=canvheight)
            return (int(self.width), int(self.height))

        def _window_width(self):
            return int(self.width)

        def _window_height(self):
            return int(self.height)

        def _title(self, titlestring=None):
            if titlestring is None:
                return getattr(self, "_title", "Basthon Turtle")
            self._title = str(titlestring)
            self._emit_live({"type": "title", "title": self._title})

        def _onscreenclick(self, fun, btn=1, add=None):
            btn_num = int(btn)
            key = (None, f"screenclick_{btn_num}")
            if fun is None:
                self._live_event_handlers.pop(key, None)
            elif add:
                self._live_event_handlers.setdefault(key, []).append(fun)
            else:
                self._live_event_handlers[key] = [fun]
            self._emit_live({
                "type": "bind",
                "target": "screen_click",
                "button": btn_num,
                "enabled": bool(self._live_event_handlers.get(key)),
            })

        def _ontimer(self, fun, t=0):
            if fun is None:
                return
            if not hasattr(self, "_timers"):
                _init_screen_extra_state(self)
            _ensure_live_session(self)
            delay_s = max(0.0, float(t) / 1000.0)
            self._timers.append((time.monotonic() + delay_s, fun))

        def _clearscreen(self):
            for t_obj in list(self._turtles):
                t_obj._drawing_items.clear()
                t_obj._fillitem = None
                t_obj._fillpath = None
            buf = getattr(self, "_tracer_buffer", None)
            if buf is not None:
                buf.clear()
            timers = getattr(self, "_timers", None)
            if timers is not None:
                timers.clear()
            self._live_event_handlers.clear()
            self.background_color = "white"
            self._scene_finished = False
            self._emit_live({
                "type": "clearscreen",
                "background": "white",
                "reset": False,
            })

        def _resetscreen(self):
            for t_obj in list(self._turtles):
                t_obj.reset()
            self._clearscreen()

        def _bye(self):
            self.update()
            self._bye_requested = True

        def _turtle_dot(self, size=None, color=None):
            res = orig_turtle_dot(self, size=size, color=color)
            eff_size = max(self._pensize + 4, 2 * self._pensize) if size is None else size
            eff_color = self._pencolor if color is None else color
            rendered = bt_mod._browser_color(eff_color or "black")
            radius = max(1, eff_size) / 2
            x, y = self.screen._convert_coordinates(*self._position)
            self.screen._emit_live({
                "type": "dot",
                "turtle": self._live_id,
                "position": [x, y],
                "radius": radius,
                "color": rendered,
            })
            return res

        def _done():
            scr = bt_mod.Singleton._instances.get(Screen)
            if scr is not None:
                scr.update()
            return orig_done()

        def _mainloop():
            _done()
            scr = bt_mod.Singleton._instances.get(Screen)
            if scr is None:
                return
            session = scr._standalone_session
            has_hooks = bool(scr._live_event_handlers or getattr(scr, "_timers", None))
            if session is not None and has_hooks:
                wait_fn = getattr(session, "wait_for_disconnect", None)
                if wait_fn is not None:
                    wait_fn()

        def _exitonclick(self, *args, **kwargs):
            _done()
            while True:
                _bridge.check_interrupt()
                events = _bridge.poll_events(50)
                for ev in events:
                    if ev.get("type") in ("quit", "mousedown"):
                        return
                    if ev.get("type") == "bt_event" and ev.get("event", {}).get("event") in (
                        "pointerdown", "click", "screenclick_1", "screenclick_2", "screenclick_3",
                    ):
                        return

        def _turtle_onclick(self, fun, btn=1, add=None):
            btn_num = int(btn)
            key = (self._live_id, f"click_{btn_num}")
            handlers = self.screen._live_event_handlers
            if fun is None:
                handlers.pop(key, None)
            elif add:
                handlers.setdefault(key, []).append(fun)
            else:
                handlers[key] = [fun]
            self.screen._emit_live({
                "type": "bind",
                "turtle": self._live_id,
                "event": "click",
                "button": btn_num,
                "enabled": bool(handlers.get(key)),
            })

        Screen.reset = _reset
        Screen._emit_live = _emit_live
        Screen.tracer = _tracer
        Screen.update = _update
        Screen.setup = _setup
        Screen.screensize = _screensize
        Screen.window_width = _window_width
        Screen.window_height = _window_height
        Screen.title = _title
        Screen.onscreenclick = _onscreenclick
        Screen.onclick = _onscreenclick
        Screen.ontimer = _ontimer
        Screen.clearscreen = _clearscreen
        Screen.clear = _clearscreen
        Screen.resetscreen = _resetscreen
        Screen.bye = _bye
        Screen.exitonclick = _exitonclick
        Screen.done = lambda self: _done()
        Screen.mainloop = lambda self: _mainloop()

        Turtle.dot = _turtle_dot
        Turtle.onclick = _turtle_onclick

        bt_mod.done = _done
        bt_mod.show_scene = _done
        bt_mod.mainloop = _mainloop

        existing = bt_mod.Singleton._instances.get(Screen)
        if existing is not None and not hasattr(existing, "_tracer_n"):
            _init_screen_extra_state(existing)

        bt_mod._pytogether_hooked = True


def reset_run():
    reset_transport()
    if "basthon.turtle" in sys.modules:
        bt_mod = sys.modules["basthon.turtle"]
        bt_mod.restart()
        scr = bt_mod.Singleton._instances.get(bt_mod.Screen)
        if scr is not None:
            _init_screen_extra_state(scr)
            sess = getattr(scr, "_standalone_session", None)
            if sess is not None:
                try:
                    sess.close()
                except Exception:
                    pass
                scr._standalone_session = None
            scr._live_initialized = False


def flush_run():
    if "basthon.turtle" in sys.modules:
        bt_mod = sys.modules["basthon.turtle"]
        scr = bt_mod.Singleton._instances.get(bt_mod.Screen)
        if scr is not None:
            scr.update()
            if (scr._turtles or scr.frame_index or getattr(scr, "_live_initialized", False)) and not scr._scene_finished:
                bt_mod.done()
