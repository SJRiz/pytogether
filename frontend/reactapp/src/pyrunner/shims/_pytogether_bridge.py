import json
import time

try:
    import js as _js_mod
except ImportError:
    _js_mod = None


def _get_bridge():
    if _js_mod is None:
        return None
    return getattr(_js_mod, "__pytogetherBridge", None)


def check_interrupt():
    b = _get_bridge()
    if b is not None and b.isInterrupted():
        raise KeyboardInterrupt()


def send_ui(payload: dict):
    b = _get_bridge()
    if b is None:
        return
    b.sendUi(json.dumps(payload))


def send_frame(width: int, height: int, rgba_bytes: bytes):
    b = _get_bridge()
    if b is None:
        return
    b.sendFrame(int(width), int(height), rgba_bytes)


def poll_events(wait_ms: int = 0) -> list:
    b = _get_bridge()
    if b is None:
        return []
    raw = b.pollEvents(int(wait_ms))
    events = json.loads(raw) if raw else []
    for ev in events:
        if ev.get("type") == "__stop__":
            raise KeyboardInterrupt()
    check_interrupt()
    return events


def get_mouse_state():
    b = _get_bridge()
    if b is None:
        return None
    raw = b.getMouseState()
    if not raw:
        return None
    return json.loads(raw)


def sleep_ms(ms: float):
    ms_int = int(round(ms))
    if ms_int <= 0:
        check_interrupt()
        return
    b = _get_bridge()
    if b is not None:
        b.sleepMs(ms_int)
        check_interrupt()
    else:
        time.sleep(ms_int / 1000.0)
