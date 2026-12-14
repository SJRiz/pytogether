"""Pygame-CE browser bridge for running synchronous pygame inside PyTogether's Web Worker."""

import base64
import time
import types
import _pytogether_bridge as _bridge

_INSTALLED = False


def _build_key_map(pygame):
    mapping = {
        "Backspace": pygame.K_BACKSPACE,
        "Tab": pygame.K_TAB,
        "Enter": pygame.K_RETURN,
        "NumpadEnter": pygame.K_KP_ENTER,
        "Escape": pygame.K_ESCAPE,
        "Space": pygame.K_SPACE,
        "ArrowUp": pygame.K_UP,
        "ArrowDown": pygame.K_DOWN,
        "ArrowRight": pygame.K_RIGHT,
        "ArrowLeft": pygame.K_LEFT,
        "Insert": pygame.K_INSERT,
        "Delete": pygame.K_DELETE,
        "Home": pygame.K_HOME,
        "End": pygame.K_END,
        "PageUp": pygame.K_PAGEUP,
        "PageDown": pygame.K_PAGEDOWN,
        "ShiftLeft": pygame.K_LSHIFT,
        "ShiftRight": pygame.K_RSHIFT,
        "ControlLeft": pygame.K_LCTRL,
        "ControlRight": pygame.K_RCTRL,
        "AltLeft": pygame.K_LALT,
        "AltRight": pygame.K_RALT,
        "MetaLeft": pygame.K_LMETA,
        "MetaRight": pygame.K_RMETA,
        "CapsLock": pygame.K_CAPSLOCK,
        "Minus": pygame.K_MINUS,
        "Equal": pygame.K_EQUALS,
        "BracketLeft": pygame.K_LEFTBRACKET,
        "BracketRight": pygame.K_RIGHTBRACKET,
        "Backslash": pygame.K_BACKSLASH,
        "Semicolon": pygame.K_SEMICOLON,
        "Quote": pygame.K_QUOTE,
        "Backquote": pygame.K_BACKQUOTE,
        "Comma": pygame.K_COMMA,
        "Period": pygame.K_PERIOD,
        "Slash": pygame.K_SLASH,
    }
    for ch in "abcdefghijklmnopqrstuvwxyz":
        attr = f"K_{ch}"
        if hasattr(pygame, attr):
            mapping[f"Key{ch.upper()}"] = getattr(pygame, attr)
    for d in "0123456789":
        attr = f"K_{d}"
        if hasattr(pygame, attr):
            mapping[f"Digit{d}"] = getattr(pygame, attr)
            kp_attr = f"K_KP{d}"
            if hasattr(pygame, kp_attr):
                mapping[f"Numpad{d}"] = getattr(pygame, kp_attr)
    for n in range(1, 13):
        attr = f"K_F{n}"
        if hasattr(pygame, attr):
            mapping[f"F{n}"] = getattr(pygame, attr)
    return mapping


class _KeyState:
    """Sequence-like wrapper supporting pygame.key.get_pressed()[pygame.K_*]."""

    def __init__(self, pressed_set):
        self._pressed = set(pressed_set)

    def __getitem__(self, key):
        if isinstance(key, slice):
            return [1 if k in self._pressed else 0 for k in range(*key.indices(512))]
        return 1 if key in self._pressed else 0

    def __len__(self):
        return 512

    def __iter__(self):
        for k in range(512):
            yield 1 if k in self._pressed else 0

    def __bool__(self):
        return bool(self._pressed)


def install_pygame_bridge():
    global _INSTALLED
    import pygame

    if _INSTALLED and getattr(pygame, "_pytogether_patched", False):
        return

    _state = {
        "display_init": False,
        "screen": None,
        "size": (640, 480),
        "caption": "Pygame Window",
        "start_ms": time.monotonic() * 1000.0,
        "event_queue": [],
        "allowed": None,
        "blocked": set(),
        "pressed_keys": set(),
        "tapped_keys": set(),
        "mods": 0,
        "mouse_pos": (0, 0),
        "mouse_rel": [0, 0],
        "mouse_buttons": [False, False, False],
        "mouse_visible": True,
        "timers": {},  # event_type -> [interval_ms, next_fire_ms, loops]
        "repeat_delay": 0,
        "repeat_interval": 0,
    }

    code_map = _build_key_map(pygame)
    rev_key_map = {v: k for k, v in code_map.items()}
    RealEvent = pygame.event.Event

    def _translate_keycode(ev):
        code = ev.get("code") or ""
        if code in code_map:
            return code_map[code]
        key = ev.get("key") or ""
        if len(key) == 1:
            low = key.lower()
            attr = f"K_{low}"
            if hasattr(pygame, attr):
                return getattr(pygame, attr)
            return ord(low)
        return 0

    def _compute_mods(ev):
        m = 0
        if ev.get("shiftKey"):
            m |= pygame.KMOD_SHIFT
        if ev.get("ctrlKey"):
            m |= pygame.KMOD_CTRL
        if ev.get("altKey"):
            m |= pygame.KMOD_ALT
        if ev.get("metaKey"):
            m |= pygame.KMOD_META
        return m

    def _pump_bridge(wait_ms=0):
        raw_events = _bridge.poll_events(wait_ms)
        now_ms = time.monotonic() * 1000.0

        # Fire any due pygame.time.set_timer timers
        expired_timers = []
        for ev_type, timer_info in list(_state["timers"].items()):
            interval_ms, next_fire_ms, loops = timer_info
            if interval_ms > 0 and now_ms >= next_fire_ms:
                _state["event_queue"].append(RealEvent(ev_type))
                if loops == 1:
                    expired_timers.append(ev_type)
                else:
                    if loops > 1:
                        timer_info[2] = loops - 1
                    timer_info[1] = now_ms + interval_ms
        for ev_type in expired_timers:
            _state["timers"].pop(ev_type, None)

        # Sync live mouse state if SAB shared memory is available
        live_mouse = _bridge.get_mouse_state()
        if live_mouse is not None:
            old_x, old_y = _state["mouse_pos"]
            nx, ny = int(live_mouse["x"]), int(live_mouse["y"])
            _state["mouse_rel"][0] += nx - old_x
            _state["mouse_rel"][1] += ny - old_y
            _state["mouse_pos"] = (nx, ny)
            btns = int(live_mouse["buttons"])
            _state["mouse_buttons"] = [bool(btns & 1), bool(btns & 2), bool(btns & 4)]

        for ev in raw_events:
            et = ev.get("type")
            if et == "quit":
                _state["event_queue"].append(RealEvent(pygame.QUIT))
            elif et == "blur":
                _state["pressed_keys"].clear()
                _state["mods"] = 0
                _state["mouse_buttons"] = [False, False, False]
            elif et == "keydown":
                if ev.get("repeat") and _state["repeat_delay"] <= 0:
                    continue
                kc = _translate_keycode(ev)
                mods = _compute_mods(ev)
                _state["mods"] = mods
                if kc:
                    _state["pressed_keys"].add(kc)
                    _state["tapped_keys"].add(kc)
                unicode_ch = ev.get("key") or ""
                if len(unicode_ch) != 1:
                    unicode_ch = "\r" if kc == pygame.K_RETURN else ("\t" if kc == pygame.K_TAB else "")
                _state["event_queue"].append(
                    RealEvent(pygame.KEYDOWN, key=kc, mod=mods, unicode=unicode_ch, scancode=0)
                )
            elif et == "keyup":
                kc = _translate_keycode(ev)
                mods = _compute_mods(ev)
                _state["mods"] = mods
                _state["pressed_keys"].discard(kc)
                _state["event_queue"].append(
                    RealEvent(pygame.KEYUP, key=kc, mod=mods, scancode=0)
                )
            elif et == "mousemove":
                pos = (int(ev.get("x", 0)), int(ev.get("y", 0)))
                rel = (pos[0] - _state["mouse_pos"][0], pos[1] - _state["mouse_pos"][1])
                _state["mouse_pos"] = pos
                _state["mouse_rel"][0] += rel[0]
                _state["mouse_rel"][1] += rel[1]
                btns = int(ev.get("buttons", 0))
                btn_tuple = (int(bool(btns & 1)), int(bool(btns & 2)), int(bool(btns & 4)))
                _state["mouse_buttons"] = [bool(btns & 1), bool(btns & 2), bool(btns & 4)]
                _state["event_queue"].append(
                    RealEvent(pygame.MOUSEMOTION, pos=pos, rel=rel, buttons=btn_tuple, touch=False)
                )
            elif et in ("mousedown", "mouseup"):
                pos = (int(ev.get("x", 0)), int(ev.get("y", 0)))
                _state["mouse_pos"] = pos
                js_btn = int(ev.get("button", 0))
                pg_btn = 1 if js_btn == 0 else (2 if js_btn == 1 else (3 if js_btn == 2 else js_btn + 1))
                is_down = et == "mousedown"
                if 1 <= pg_btn <= 3:
                    _state["mouse_buttons"][pg_btn - 1] = is_down
                ev_code = pygame.MOUSEBUTTONDOWN if is_down else pygame.MOUSEBUTTONUP
                _state["event_queue"].append(
                    RealEvent(ev_code, pos=pos, button=pg_btn, touch=False)
                )
            elif et == "wheel":
                dx = float(ev.get("deltaX", 0))
                dy = float(ev.get("deltaY", 0))
                wx = -1 if dx > 0 else (1 if dx < 0 else 0)
                wy = -1 if dy > 0 else (1 if dy < 0 else 0)
                if hasattr(pygame, "MOUSEWHEEL"):
                    _state["event_queue"].append(
                        RealEvent(pygame.MOUSEWHEEL, flipped=False, x=wx, y=wy, precise_x=float(-dx / 100.0), precise_y=float(-dy / 100.0), touch=False)
                    )

    def _is_event_allowed(ev_type):
        if ev_type in _state["blocked"]:
            return False
        if _state["allowed"] is not None:
            return ev_type in _state["allowed"]
        return True

    # ---- pygame.display ----
    class _DisplayInfo:
        def __init__(self, w, h):
            self.current_w = w
            self.current_h = h
            self.hw = 0
            self.wm = 1
            self.video_mem = 0
            self.bitsize = 32
            self.bytesize = 4
            self.masks = (0x00FF0000, 0x0000FF00, 0x000000FF, 0)
            self.shifts = (16, 8, 0, 0)
            self.losses = (0, 0, 0, 8)
            self.blit_hw = 0
            self.blit_hw_CC = 0
            self.blit_hw_A = 0
            self.blit_sw = 1
            self.blit_sw_CC = 1
            self.blit_sw_A = 1

    display_mod = types.ModuleType("pygame.display")

    def display_init():
        _state["display_init"] = True

    def display_quit():
        _state["display_init"] = False
        _state["screen"] = None

    def display_get_init():
        return _state["display_init"]

    def display_set_mode(size=(640, 480), flags=0, depth=0, display=0, vsync=0):
        w, h = int(size[0] or 640), int(size[1] or 480)
        _state["display_init"] = True
        _state["size"] = (w, h)
        # Keep opaque surface unless caller explicitly asks for SRCALPHA
        surf_flags = pygame.SRCALPHA if (flags & pygame.SRCALPHA) else 0
        surf = pygame.Surface((w, h), surf_flags, 32)
        surf.fill((0, 0, 0))
        _state["screen"] = surf
        _bridge.send_ui({
            "kind": "pygame_init",
            "width": w,
            "height": h,
            "caption": _state["caption"],
        })
        return surf

    def display_get_surface():
        return _state["screen"]

    def display_flip():
        surf = _state["screen"]
        if surf is None:
            return
        _bridge.check_interrupt()
        _state["tapped_keys"].clear()
        w, h = surf.get_size()
        rgba = pygame.image.tobytes(surf, "RGBA")
        _bridge.send_frame(w, h, rgba)

    def display_update(rectangle=None):
        display_flip()

    def display_set_caption(title, icontitle=None):
        _state["caption"] = str(title)
        _bridge.send_ui({"kind": "pygame_caption", "caption": _state["caption"]})

    def display_get_caption():
        return (_state["caption"], _state["caption"])

    def display_set_icon(surface):
        pass

    def display_info():
        return _DisplayInfo(*_state["size"])

    def display_get_window_size():
        return _state["size"]

    def display_get_desktop_sizes():
        return [_state["size"]]

    def display_list_modes(depth=0, flags=0, display=0):
        return [(1280, 720), (800, 600), (640, 480)]

    def display_mode_ok(size, flags=0, depth=0, display=0):
        return 32

    def display_get_active():
        return _state["display_init"]

    display_mod.init = display_init
    display_mod.quit = display_quit
    display_mod.get_init = display_get_init
    display_mod.set_mode = display_set_mode
    display_mod.get_surface = display_get_surface
    display_mod.flip = display_flip
    display_mod.update = display_update
    display_mod.set_caption = display_set_caption
    display_mod.get_caption = display_get_caption
    display_mod.set_icon = display_set_icon
    display_mod.Info = display_info
    display_mod.get_window_size = display_get_window_size
    display_mod.get_desktop_sizes = display_get_desktop_sizes
    display_mod.list_modes = display_list_modes
    display_mod.mode_ok = display_mode_ok
    display_mod.get_active = display_get_active
    display_mod.get_driver = lambda: "pytogether_canvas"
    display_mod.toggle_fullscreen = lambda: 0

    # ---- pygame.event ----
    event_mod = types.ModuleType("pygame.event")
    event_mod.Event = RealEvent
    event_mod.event_name = pygame.event.event_name
    event_mod.custom_type = getattr(pygame.event, "custom_type", lambda: pygame.USEREVENT + 1)

    def event_pump():
        _pump_bridge(0)

    def event_get(eventtype=None, pump=True, exclude=None):
        if pump:
            _pump_bridge(0)
        if eventtype is None and exclude is None:
            out = [ev for ev in _state["event_queue"] if _is_event_allowed(ev.type)]
            _state["event_queue"] = []
            return out
        types_set = None
        if eventtype is not None:
            types_set = {eventtype} if isinstance(eventtype, int) else set(eventtype)
        exclude_set = set()
        if exclude is not None:
            exclude_set = {exclude} if isinstance(exclude, int) else set(exclude)
        kept = []
        out = []
        for ev in _state["event_queue"]:
            match = (types_set is None or ev.type in types_set) and (ev.type not in exclude_set)
            if match and _is_event_allowed(ev.type):
                out.append(ev)
            else:
                kept.append(ev)
        _state["event_queue"] = kept
        return out

    def event_poll():
        _pump_bridge(0)
        for idx, ev in enumerate(_state["event_queue"]):
            if _is_event_allowed(ev.type):
                return _state["event_queue"].pop(idx)
        return RealEvent(pygame.NOEVENT)

    def event_wait(timeout=0):
        deadline = None if not timeout else (time.monotonic() * 1000.0 + timeout)
        while True:
            _pump_bridge(0)
            for idx, ev in enumerate(_state["event_queue"]):
                if _is_event_allowed(ev.type):
                    return _state["event_queue"].pop(idx)
            wait_slice = 50
            if deadline is not None:
                rem = deadline - time.monotonic() * 1000.0
                if rem <= 0:
                    return RealEvent(pygame.NOEVENT)
                wait_slice = min(50, max(1, int(rem)))
            _pump_bridge(wait_slice)

    def event_peek(eventtype=None, pump=True):
        if pump:
            _pump_bridge(0)
        if eventtype is None:
            return any(_is_event_allowed(ev.type) for ev in _state["event_queue"])
        types_set = {eventtype} if isinstance(eventtype, int) else set(eventtype)
        return any(ev.type in types_set and _is_event_allowed(ev.type) for ev in _state["event_queue"])

    def event_clear(eventtype=None, pump=True):
        event_get(eventtype=eventtype, pump=pump)

    def event_post(ev):
        if _is_event_allowed(ev.type):
            _state["event_queue"].append(ev)
            return True
        return False

    def event_set_allowed(t):
        if t is None:
            _state["allowed"] = None
            return
        if _state["allowed"] is None:
            _state["allowed"] = set()
        if isinstance(t, int):
            _state["allowed"].add(t)
        else:
            _state["allowed"].update(t)

    def event_set_blocked(t):
        if t is None:
            _state["blocked"].clear()
            return
        if isinstance(t, int):
            _state["blocked"].add(t)
        else:
            _state["blocked"].update(t)

    def event_get_blocked(t):
        return t in _state["blocked"]

    event_mod.pump = event_pump
    event_mod.get = event_get
    event_mod.poll = event_poll
    event_mod.wait = event_wait
    event_mod.peek = event_peek
    event_mod.clear = event_clear
    event_mod.post = event_post
    event_mod.set_allowed = event_set_allowed
    event_mod.set_blocked = event_set_blocked
    event_mod.get_blocked = event_get_blocked
    event_mod.set_grab = lambda x: None
    event_mod.get_grab = lambda: False

    # ---- pygame.key ----
    key_mod = types.ModuleType("pygame.key")

    def key_get_pressed():
        _pump_bridge(0)
        return _KeyState(_state["pressed_keys"] | _state["tapped_keys"])

    key_mod.get_pressed = key_get_pressed
    key_mod.get_mods = lambda: _state["mods"]
    key_mod.set_mods = lambda m: _state.__setitem__("mods", int(m))
    key_mod.get_focused = lambda: True

    def key_set_repeat(delay=0, interval=0):
        _state["repeat_delay"] = int(delay)
        _state["repeat_interval"] = int(interval or delay)

    key_mod.set_repeat = key_set_repeat
    key_mod.get_repeat = lambda: (_state["repeat_delay"], _state["repeat_interval"])

    def key_name(key, use_compat=True):
        if key in rev_key_map:
            code = rev_key_map[key]
            if code.startswith("Key"):
                return code[3:].lower()
            if code.startswith("Digit"):
                return code[5:]
            return code.lower()
        if 32 <= key <= 126:
            return chr(key)
        return "unknown"

    def key_code(name):
        n = str(name).strip().lower()
        attr = f"K_{n}"
        if hasattr(pygame, attr):
            return getattr(pygame, attr)
        if len(n) == 1:
            return ord(n)
        raise ValueError(f"Unknown key name: {name}")

    key_mod.name = key_name
    key_mod.key_code = key_code
    key_mod.start_text_input = lambda: None
    key_mod.stop_text_input = lambda: None
    key_mod.set_text_input_rect = lambda r: None

    # ---- pygame.mouse ----
    mouse_mod = types.ModuleType("pygame.mouse")

    def mouse_get_pos():
        live = _bridge.get_mouse_state()
        if live is not None:
            _state["mouse_pos"] = (int(live["x"]), int(live["y"]))
        return _state["mouse_pos"]

    def mouse_get_rel():
        rel = tuple(_state["mouse_rel"])
        _state["mouse_rel"] = [0, 0]
        return rel

    def mouse_get_pressed(num_buttons=3):
        live = _bridge.get_mouse_state()
        if live is not None:
            btns = int(live["buttons"])
            _state["mouse_buttons"] = [bool(btns & 1), bool(btns & 2), bool(btns & 4)]
        b = _state["mouse_buttons"]
        if num_buttons == 5:
            return (b[0], b[1], b[2], False, False)
        return (b[0], b[1], b[2])

    def mouse_set_pos(pos):
        _state["mouse_pos"] = (int(pos[0]), int(pos[1]))

    def mouse_set_visible(value):
        prev = _state["mouse_visible"]
        _state["mouse_visible"] = bool(value)
        return prev

    mouse_mod.get_pos = mouse_get_pos
    mouse_mod.get_rel = mouse_get_rel
    mouse_mod.get_pressed = mouse_get_pressed
    mouse_mod.set_pos = mouse_set_pos
    mouse_mod.set_visible = mouse_set_visible
    mouse_mod.get_visible = lambda: _state["mouse_visible"]
    mouse_mod.get_focused = lambda: True
    mouse_mod.set_cursor = lambda *a, **kw: None
    mouse_mod.get_cursor = lambda: None

    # ---- pygame.time ----
    time_mod = types.ModuleType("pygame.time")

    def time_get_ticks():
        return int(time.monotonic() * 1000.0 - _state["start_ms"])

    def time_wait(milliseconds):
        t0 = time.monotonic() * 1000.0
        _bridge.sleep_ms(max(0, int(milliseconds)))
        return int(time.monotonic() * 1000.0 - t0)

    def time_delay(milliseconds):
        return time_wait(milliseconds)

    def time_set_timer(event, millis, loops=0):
        ev_type = event.type if hasattr(event, "type") else int(event)
        if millis <= 0:
            _state["timers"].pop(ev_type, None)
        else:
            _state["timers"][ev_type] = [int(millis), time.monotonic() * 1000.0 + int(millis), int(loops)]

    class Clock:
        def __init__(self):
            self._last = time.monotonic() * 1000.0
            self._raw_time = 0.0
            self._time = 0.0
            self._fps = 0.0

        def tick(self, framerate=0):
            _bridge.check_interrupt()
            now = time.monotonic() * 1000.0
            elapsed = now - self._last
            self._raw_time = elapsed
            if framerate and framerate > 0:
                target = 1000.0 / float(framerate)
                rem = target - elapsed
                if rem > 1.0:
                    _bridge.sleep_ms(rem)
                now = time.monotonic() * 1000.0
                elapsed = now - self._last
            self._last = now
            self._time = elapsed
            if elapsed > 0:
                inst_fps = 1000.0 / elapsed
                self._fps = inst_fps if self._fps == 0 else (self._fps * 0.85 + inst_fps * 0.15)
            return int(round(elapsed))

        def tick_busy_loop(self, framerate=0):
            return self.tick(framerate)

        def get_time(self):
            return int(round(self._time))

        def get_rawtime(self):
            return int(round(self._raw_time))

        def get_fps(self):
            return float(self._fps)

    time_mod.get_ticks = time_get_ticks
    time_mod.wait = time_wait
    time_mod.delay = time_delay
    time_mod.set_timer = time_set_timer
    time_mod.Clock = Clock

    # ---- pygame.font safety wrap ----
    try:
        pygame.font.init()
        _orig_sysfont = pygame.font.SysFont
        _orig_font_cls = pygame.font.Font

        def _safe_sysfont(name, size, bold=False, italic=False, constructor=None):
            try:
                return _orig_sysfont(name, size, bold, italic)
            except Exception:
                return _orig_font_cls(None, int(size))

        pygame.font.SysFont = _safe_sysfont
    except Exception:
        pass

    # ---- pygame.mixer lightweight Web Audio bridge ----
    mixer_mod = types.ModuleType("pygame.mixer")
    _mixer_state = {"init": False, "sound_seq": 0}

    class _Sound:
        def __init__(self, file=None, buffer=None):
            _mixer_state["sound_seq"] += 1
            self._id = _mixer_state["sound_seq"]
            self._vol = 1.0
            raw = None
            if buffer is not None:
                raw = bytes(buffer)
            elif isinstance(file, (str, bytes)):
                try:
                    with open(file, "rb") as fh:
                        raw = fh.read()
                except Exception:
                    raw = None
            elif hasattr(file, "read"):
                raw = file.read()
            self._b64 = base64.b64encode(raw).decode("ascii") if raw else None

        def play(self, loops=0, maxtime=0, fade_ms=0):
            if self._b64:
                _bridge.send_ui({
                    "kind": "pygame_sound",
                    "data": self._b64,
                    "volume": self._vol,
                    "loops": int(loops),
                })
            return _Channel()

        def stop(self):
            pass

        def set_volume(self, value):
            self._vol = max(0.0, min(1.0, float(value)))

        def get_volume(self):
            return self._vol

        def get_length(self):
            return 0.0

    class _Channel:
        def play(self, sound, loops=0, maxtime=0, fade_ms=0):
            sound.play(loops=loops, maxtime=maxtime, fade_ms=fade_ms)

        def stop(self):
            pass

        def set_volume(self, value, r=None):
            pass

        def get_busy(self):
            return False

    music_mod = types.ModuleType("pygame.mixer.music")
    music_mod.load = lambda *a, **kw: None
    music_mod.play = lambda *a, **kw: None
    music_mod.stop = lambda: None
    music_mod.pause = lambda: None
    music_mod.unpause = lambda: None
    music_mod.set_volume = lambda v: None
    music_mod.get_busy = lambda: False

    mixer_mod.init = lambda *a, **kw: _mixer_state.__setitem__("init", True)
    mixer_mod.pre_init = lambda *a, **kw: None
    mixer_mod.quit = lambda: _mixer_state.__setitem__("init", False)
    mixer_mod.get_init = lambda: (44100, -16, 2) if _mixer_state["init"] else None
    mixer_mod.Sound = _Sound
    mixer_mod.Channel = lambda id=0: _Channel()
    mixer_mod.set_num_channels = lambda n: None
    mixer_mod.get_num_channels = lambda: 8
    mixer_mod.stop = lambda: None
    mixer_mod.music = music_mod

    # ---- pygame.init / pygame.quit ----
    def safe_init():
        display_init()
        ok = 1
        fail = 0
        try:
            pygame.font.init()
            ok += 1
        except Exception:
            fail += 1
        try:
            mixer_mod.init()
            ok += 1
        except Exception:
            fail += 1
        return (ok, fail)

    def safe_quit():
        display_quit()
        mixer_mod.quit()

    def _reset_pygame():
        _state["display_init"] = False
        _state["screen"] = None
        _state["size"] = (640, 480)
        _state["caption"] = "Pygame Window"
        _state["start_ms"] = time.monotonic() * 1000.0
        _state["event_queue"] = []
        _state["allowed"] = None
        _state["blocked"] = set()
        _state["pressed_keys"] = set()
        _state["tapped_keys"] = set()
        _state["mods"] = 0
        _state["mouse_pos"] = (0, 0)
        _state["mouse_rel"] = [0, 0]
        _state["mouse_buttons"] = [False, False, False]
        _state["mouse_visible"] = True
        _state["timers"] = {}
        _state["repeat_delay"] = 0
        _state["repeat_interval"] = 0

    import sys
    pygame.display = display_mod
    pygame.event = event_mod
    pygame.key = key_mod
    pygame.mouse = mouse_mod
    pygame.time = time_mod
    pygame.mixer = mixer_mod
    pygame.init = safe_init
    pygame.quit = safe_quit
    pygame.get_init = lambda: _state["display_init"]
    pygame._pytogether_patched = True
    pygame._pytogether_reset = _reset_pygame

    sys.modules["pygame.display"] = display_mod
    sys.modules["pygame.event"] = event_mod
    sys.modules["pygame.key"] = key_mod
    sys.modules["pygame.mouse"] = mouse_mod
    sys.modules["pygame.time"] = time_mod
    sys.modules["pygame.mixer"] = mixer_mod
    sys.modules["pygame.mixer.music"] = music_mod

    _INSTALLED = True
