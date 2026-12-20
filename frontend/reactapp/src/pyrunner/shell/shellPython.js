// Python additions appended to PYTHON_RUNNER_WRAPPER in Worker.js.
// Relies on wrapper globals: default_runner, _ensure_gui_bridges, _flush_shims,
// _install_asyncio_hooks, _is_stop_requested, _cancel_active_task,
// _maybe_rewrite_asyncio_run (patched for mode="single"), _ACTIVE_ASYNC_TASK,
// _USER_CANCELLED, _RUN_ACTIVE, _PENDING_ASYNCIO_RUNS, _ORIG_ASYNCIO_RUN,
// _patched_asyncio_run.
export const SHELL_PYTHON = `
import codeop as _codeop
import linecache as _linecache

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


def shell_status(source):
    """Return 'complete' | 'incomplete' | 'syntax'.
    codeop alone is not enough:
    - append newline so one-line compound statements complete
    - enable PyCF_ALLOW_TOP_LEVEL_AWAIT so top-level await / async with buffer properly
    - compound block without blank-line terminator stays incomplete
    - trailing backslash is incomplete, not syntax
    - multi-statement paste: single-mode rejects, ast.parse accepts
    """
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
    """Execute a REPL shell chunk in default_runner.console.locals.
    Differences from check_entry:
    - filename '<shell>' (no /main.py linecache clobber, no '<shell>' disk file)
    - no _reset_shims (turtle/pygame/tk state persists across chunks)
    - AST statement splitting (single mode compiles only one statement)
    - own try/except so errors stop remaining pasted statements and cancels re-raise
    """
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
