export const SHELL_PYTHON = `
import codeop as _codeop
import linecache as _linecache
import re as _re

_SHELL_COMPOUND = tuple(
    cls for cls in (
        ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef,
        ast.For, ast.AsyncFor, ast.While, ast.If, ast.With,
        ast.AsyncWith, ast.Try,
        getattr(ast, "TryStar", None),
        getattr(ast, "Match", None),
    ) if cls is not None
)

_SHELL_COMPILER = _codeop.CommandCompiler()
_SHELL_COMPILER.compiler.flags |= ast.PyCF_ALLOW_TOP_LEVEL_AWAIT

_PIP_INSTALL_RE = _re.compile(
    r"^[ \\t]*(?:[!%]?[ \\t]*pip3?|python3?[ \\t]+-m[ \\t]+pip)[ \\t]+install\\b(.*)$",
    _re.IGNORECASE | _re.MULTILINE,
)


def _pip_install_note(source):
    match = _PIP_INSTALL_RE.search(source)
    if not match:
        return None
    pkg_hint = None
    for tok in match.group(1).split():
        if tok.startswith("-"):
            continue
        cleaned = _re.split(r"[=<>!~\\[]", tok, maxsplit=1)[0].strip("\\"'")
        if cleaned and cleaned.replace("-", "_").isidentifier():
            pkg_hint = cleaned.replace("-", "_")
            break
    example = f"import {pkg_hint}" if pkg_hint else "import numpy"
    return (
        f"Note: You don't need pip install here — PyTogether automatically "
        f"installs supported packages when you import them (e.g. {example}).\\n"
    )


def shell_status(source):
    """Return 'complete', 'incomplete', or 'syntax' for shell input buffering."""
    try:
        code = _SHELL_COMPILER(source + "\\n", "<shell>", "single")
    except (SyntaxError, OverflowError, ValueError):
        try:
            ast.parse(source)
            return "complete"
        except SyntaxError:
            if not source.endswith("\\n"):
                try:
                    if _SHELL_COMPILER(source, "<shell>", "exec") is None:
                        return "incomplete"
                except (SyntaxError, OverflowError, ValueError):
                    pass
            return "incomplete" if source.rstrip().endswith("\\\\") else "syntax"
    if code is None:
        return "incomplete"
    # Keep multi-line compound blocks open until terminated by a blank line
    lines = source.split("\\n")
    if len(lines) > 1 and lines[-1].strip() != "":
        try:
            tree = ast.parse(source)
            if tree.body and isinstance(tree.body[-1], _SHELL_COMPOUND):
                return "incomplete"
        except SyntaxError:
            pass
    return "complete"


def _collect_shell_asyncio_aliases():
    extra_asyncio = set()
    extra_run = set()
    locs = default_runner.console.locals
    for name, val in list(locs.items()):
        if val is asyncio:
            extra_asyncio.add(name)
        elif val is _patched_asyncio_run or val is _ORIG_ASYNCIO_RUN:
            extra_run.add(name)
    return extra_asyncio, extra_run


def _is_shell_interrupt(exc):
    if isinstance(exc, (asyncio.CancelledError, KeyboardInterrupt)):
        return True
    if _is_stop_requested():
        return True
    if type(exc).__name__ == "JsException" and "InterruptError" in str(exc):
        return True
    return False


async def check_shell_chunk(source, callback):
    """Execute a REPL shell chunk in default_runner.console.locals without resetting shims."""
    global _ACTIVE_ASYNC_TASK, _USER_CANCELLED, _RUN_ACTIVE, _PENDING_ASYNCIO_RUNS
    default_runner.filename = "<shell>"
    default_runner.set_callback(callback)
    _ensure_gui_bridges()
    _install_asyncio_hooks()

    _USER_CANCELLED = False
    _PENDING_ASYNCIO_RUNS = []
    _RUN_ACTIVE = True
    baseline_tasks = set(asyncio.all_tasks())
    current_task = asyncio.current_task()
    if current_task is not None:
        baseline_tasks.add(current_task)

    prev_flush_length = default_runner.output_buffer.flush_length
    default_runner.output_buffer.flush_length = 4096

    async def _run_body():
        from python_runner.runner import FakeStdin
        sys.stdin = FakeStdin(default_runner.readline)
        builtins.input = default_runner.input
        time.sleep = default_runner.sleep
        default_runner.output_buffer.reset()

        try:
            tree = ast.parse(source, filename="<shell>")
        except SyntaxError as e:
            default_runner.output(
                "syntax_error",
                text="".join(traceback.format_exception_only(type(e), e)),
            )
            pip_note = _pip_install_note(source)
            if pip_note:
                default_runner.output("system", text=pip_note)
            default_runner.output_buffer.flush()
            return None

        if not tree.body:
            return None

        default_runner.source_code = source
        _linecache.cache["<shell>"] = (
            len(source),
            0,
            [line + "\\n" for line in source.splitlines()],
            "<shell>",
        )

        result = None
        had_error = False
        for stmt in tree.body:
            seg = ast.get_source_segment(source, stmt) or ""
            extra_asyncio, extra_run = _collect_shell_asyncio_aliases()
            lineno_offset = (stmt.lineno - 1) if getattr(stmt, "lineno", 1) > 1 else 0
            code_obj = _maybe_rewrite_asyncio_run(
                seg,
                "<shell>",
                "single",
                extra_asyncio_aliases=extra_asyncio,
                extra_run_aliases=extra_run,
                lineno_offset=lineno_offset,
            )
            if code_obj is None:
                inter = ast.Interactive(body=[stmt])
                ast.fix_missing_locations(inter)
                code_obj = compile(
                    inter,
                    "<shell>",
                    "single",
                    flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT,
                    dont_inherit=True,
                )
            try:
                with default_runner.output_buffer.redirect_std_streams():
                    result = default_runner.execute(code_obj, mode="single")
                    while isinstance(result, collections.abc.Awaitable):
                        result = await result
            except BaseException as e:
                if _is_shell_interrupt(e):
                    default_runner.output("internal_error", text="KeyboardInterrupt\\n")
                    raise asyncio.CancelledError() from None
                default_runner.output(
                    "traceback",
                    **default_runner.serialize_traceback(e),
                )
                had_error = True
                break
            finally:
                default_runner.output_buffer.flush()

        if not had_error and _PENDING_ASYNCIO_RUNS:
            try:
                with default_runner.output_buffer.redirect_std_streams():
                    while _PENDING_ASYNCIO_RUNS:
                        pending_task = _PENDING_ASYNCIO_RUNS.pop(0)
                        await pending_task
            except BaseException as e:
                if _is_shell_interrupt(e):
                    default_runner.output("internal_error", text="KeyboardInterrupt\\n")
                    raise asyncio.CancelledError() from None
                default_runner.output(
                    "traceback",
                    **default_runner.serialize_traceback(e),
                )
            finally:
                default_runner.output_buffer.flush()
        return result

    _ACTIVE_ASYNC_TASK = asyncio.create_task(_run_body())
    try:
        await _ACTIVE_ASYNC_TASK
        if not _is_stop_requested():
            _flush_shims()
        return {"status": "ok"}
    except (asyncio.CancelledError, KeyboardInterrupt):
        return {"status": "interrupted"}
    finally:
        default_runner.output_buffer.flush_length = prev_flush_length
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
