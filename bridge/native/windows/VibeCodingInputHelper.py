"""Focus-checked Windows paste helper for VibeCoding Bridge."""

from __future__ import annotations

import ctypes
import json
import os
import re
import sys
import threading
import time
from ctypes import wintypes

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32
shell32 = ctypes.windll.shell32
CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002
INPUT_KEYBOARD = 1
KEYEVENTF_KEYUP = 0x0002
VK_CONTROL = 0x11
VK_V = 0x56
VK_A = 0x41
VK_BACK = 0x08
VK_DELETE = 0x2E
VK_RETURN = 0x0D
TARGET_PREFIX = "win32-window:"
PROVIDER_IMAGES = {
    "codex": frozenset(("codex.exe", "chatgpt.exe")),
    "claude": frozenset(("claude.exe",)),
    "dsh": frozenset(("deepseek harness.exe",)),
}
EDITABLE_CLASSES = ("edit", "richedit", "scintilla")
# CF_BITMAP, CF_METAFILEPICT, CF_PALETTE, CF_ENHMETAFILE: GDI handles, not memory.
CLIPBOARD_HANDLE_FORMATS = frozenset((2, 3, 9, 14))
CLIPBOARD_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024
# How long the transcript stays on the clipboard before the user's own content
# is put back. Long enough for an Electron application to read it after Ctrl+V.
CLIPBOARD_RESTORE_DELAY_SECONDS = 0.75
_LINE_BREAKS = re.compile(" *[\t\n\x0b\x0c\r\x85\u2028\u2029][ \t\n\x0b\x0c\r\x85\u2028\u2029]*")
_CONTROL_CHARACTERS = re.compile("[\x00-\x1f\x7f-\x9f]")
_clipboard_lock = threading.RLock()
_pending_clipboard_restore: tuple[threading.Timer, list[tuple[int, bytes]], int] | None = None
_capturing = False
_captured_output: dict | None = None
_request_stdin: str | None = None
_uia_desktop = None
_uia_keyboard = None
_claude_prompt_cache: tuple[str, tuple[int, int, str, str], float, object] | None = None
CLAUDE_PROMPT_CACHE_TTL_SECONDS = 2.0
CLAUDE_TASK_STATE_PREFIXES = (
    "Idle ", "Working ", "Running ", "Waiting ", "Needs attention ",
    "Needs input ", "Done ",
)

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="strict")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="strict")
if hasattr(sys.stdin, "reconfigure"):
    # The persistent helper receives JSON and transcript text as UTF-8 from
    # Node. Windows otherwise decodes this pipe with the active ANSI code page,
    # turning Chinese text into mojibake before it reaches the clipboard.
    sys.stdin.reconfigure(encoding="utf-8", errors="strict")

kernel32.GlobalAlloc.restype = wintypes.HGLOBAL
kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
kernel32.GlobalLock.restype = wintypes.LPVOID
kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
kernel32.GlobalFree.argtypes = [wintypes.HGLOBAL]
kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
kernel32.GlobalSize.argtypes = [wintypes.HGLOBAL]
kernel32.GlobalSize.restype = ctypes.c_size_t
user32.OpenClipboard.argtypes = [wintypes.HWND]
user32.OpenClipboard.restype = wintypes.BOOL
user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
user32.SetClipboardData.restype = wintypes.HANDLE
user32.GetClipboardData.argtypes = [wintypes.UINT]
user32.GetClipboardData.restype = wintypes.HANDLE
user32.EnumClipboardFormats.argtypes = [wintypes.UINT]
user32.EnumClipboardFormats.restype = wintypes.UINT
user32.GetClipboardSequenceNumber.restype = wintypes.DWORD
user32.RegisterClipboardFormatW.argtypes = [wintypes.LPCWSTR]
user32.RegisterClipboardFormatW.restype = wintypes.UINT
kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                ctypes.POINTER(wintypes.DWORD)]
kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
kernel32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                                 wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
kernel32.CreateFileW.restype = wintypes.HANDLE
kernel32.GetNamedPipeServerProcessId.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.ULONG)]
kernel32.GetNamedPipeServerProcessId.restype = wintypes.BOOL
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
user32.AttachThreadInput.restype = wintypes.BOOL
user32.ShowWindowAsync.argtypes = [wintypes.HWND, ctypes.c_int]
user32.ShowWindowAsync.restype = wintypes.BOOL
user32.BringWindowToTop.argtypes = [wintypes.HWND]
user32.BringWindowToTop.restype = wintypes.BOOL
user32.SetForegroundWindow.argtypes = [wintypes.HWND]
user32.SetForegroundWindow.restype = wintypes.BOOL
user32.SetFocus.argtypes = [wintypes.HWND]
user32.SetFocus.restype = wintypes.HWND
kernel32.GetCurrentThreadId.restype = wintypes.DWORD
shell32.ShellExecuteW.argtypes = [wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR,
                                  wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.c_int]
shell32.ShellExecuteW.restype = wintypes.HINSTANCE


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD),
                ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD),
                ("dwExtraInfo", wintypes.WPARAM)]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG),
                ("mouseData", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
                ("time", wintypes.DWORD), ("dwExtraInfo", wintypes.WPARAM)]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD),
                ("wParamH", wintypes.WORD)]


class INPUTUNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _anonymous_ = ("data",)
    _fields_ = [("type", wintypes.DWORD), ("data", INPUTUNION)]


class RECT(ctypes.Structure):
    _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG),
                ("right", wintypes.LONG), ("bottom", wintypes.LONG)]


class GUITHREADINFO(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("flags", wintypes.DWORD),
                ("hwndActive", wintypes.HWND), ("hwndFocus", wintypes.HWND),
                ("hwndCapture", wintypes.HWND), ("hwndMenuOwner", wintypes.HWND),
                ("hwndMoveSize", wintypes.HWND), ("hwndCaret", wintypes.HWND),
                ("rcCaret", RECT)]


user32.GetGUIThreadInfo.argtypes = [wintypes.DWORD, ctypes.POINTER(GUITHREADINFO)]
user32.GetGUIThreadInfo.restype = wintypes.BOOL
user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetClassNameW.restype = ctypes.c_int
user32.IsWindow.argtypes = [wintypes.HWND]
user32.IsWindow.restype = wintypes.BOOL


class HelperCommandError(Exception):
    def __init__(self, code: str, hint: str) -> None:
        super().__init__(hint)
        self.code = code
        self.hint = hint


def emit(value: dict) -> None:
    global _captured_output
    if _capturing:
        _captured_output = value
        return
    print(json.dumps(value, ensure_ascii=False, sort_keys=True))


def fail(code: str, hint: str) -> None:
    if _capturing:
        raise HelperCommandError(code, hint)
    print(json.dumps({"error": code, "hint": hint}, ensure_ascii=False), file=sys.stderr)
    raise SystemExit(1)


def window_info(hwnd: int) -> tuple[int, int, str, str]:
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    title_len = user32.GetWindowTextLengthW(hwnd)
    title_buf = ctypes.create_unicode_buffer(title_len + 1)
    user32.GetWindowTextW(hwnd, title_buf, len(title_buf))
    image = os.path.basename(process_image_path(int(pid.value)))
    return hwnd, int(pid.value), image, title_buf.value


def foreground() -> tuple[int, int, str, str]:
    hwnd = int(user32.GetForegroundWindow())
    if not hwnd:
        fail("no_frontmost_application", "No application currently holds focus. Click the target and retry.")
    return window_info(hwnd)


def encode_target(hwnd: int, pid: int, image: str) -> str:
    image = os.path.basename(image)
    if hwnd <= 0 or pid <= 0 or not re.fullmatch(r"[A-Za-z0-9._ -]{1,128}", image):
        fail("target_identity_unavailable", "Windows could not identify the selected window. Retry.")
    return f"{TARGET_PREFIX}{hwnd}:{pid}:{image}"


def parse_target(value: str) -> tuple[int, int, str] | None:
    match = re.fullmatch(r"win32-window:([1-9][0-9]*):([1-9][0-9]*):([A-Za-z0-9._ -]{1,128})", value)
    if not match:
        return None
    return int(match.group(1)), int(match.group(2)), match.group(3)


def matches(expected: str, image: str, _title: str = "", hwnd: int | None = None,
            pid: int | None = None) -> bool:
    expected_folded = expected.casefold()
    image_folded = os.path.basename(image).casefold()
    if expected_folded.startswith("provider:"):
        provider = expected_folded.split(":", 1)[1]
        return image_folded in PROVIDER_IMAGES.get(provider, frozenset())
    exact = parse_target(expected)
    if exact:
        return hwnd == exact[0] and pid == exact[1] and image_folded == exact[2].casefold()
    return bool(image_folded) and image_folded == os.path.basename(expected).casefold()


def target_result(window: tuple[int, int, str, str], **extra: object) -> dict:
    hwnd, pid, image, title = window
    return {"ok": True, "app": title or image, "bundleId": encode_target(hwnd, pid, image), **extra}


def wait_for_frontmost(expected: str | None, timeout_seconds: float = 2.0) -> tuple[int, int, str, str]:
    deadline = time.monotonic() + timeout_seconds
    while True:
        current = foreground()
        if not expected or matches(expected, current[2], current[3], current[0], current[1]):
            return current
        if time.monotonic() >= deadline:
            fail("target_not_frontmost", "The deep-linked application did not become the verified foreground target.")
        time.sleep(0.05)


def require_exact_foreground(expected: str | None) -> tuple[int, int, str, str]:
    if not expected or parse_target(expected) is None:
        fail("target_required", "The desktop action has no exact Windows window target. Select the task again.")
    current = foreground()
    if not matches(expected, current[2], current[3], current[0], current[1]):
        fail("focus_changed", "The foreground window is not the exact window selected for this delivery.")
    return current


def focused_control(target: tuple[int, int, str, str]) -> tuple[bool, str]:
    thread_id = user32.GetWindowThreadProcessId(target[0], None)
    info = GUITHREADINFO()
    info.cbSize = ctypes.sizeof(GUITHREADINFO)
    if not thread_id or not user32.GetGUIThreadInfo(thread_id, ctypes.byref(info)) or not info.hwndFocus:
        return False, "unknown"
    focus_pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(info.hwndFocus, ctypes.byref(focus_pid))
    if int(focus_pid.value) != target[1]:
        return False, "foreign"
    class_buffer = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(info.hwndFocus, class_buffer, len(class_buffer))
    role = class_buffer.value[:64] or "unknown"
    role_folded = role.casefold()
    editable = bool(info.hwndCaret) or any(role_folded.startswith(prefix) for prefix in EDITABLE_CLASSES)
    return editable, role


def is_provider_image(image: str) -> bool:
    image_folded = os.path.basename(image).casefold()
    return any(image_folded in images for images in PROVIDER_IMAGES.values())


def require_editable(target: tuple[int, int, str, str]) -> tuple[str, bool]:
    editable, role = focused_control(target)
    # Chromium/Electron keeps its real text editor below the native HWND focus
    # boundary, so GetGUIThreadInfo often reports the top-level Chrome widget
    # even while the prompt is visibly focused. Only relax this check for the
    # exact, already locked Codex/Claude window; every other application keeps
    # the strict editable-control requirement.
    if not editable and not is_provider_image(target[2]):
        fail("target_not_editable", "The exact target window has no verifiable editable field. Click its input and retry.")
    return role, editable


def claude_window() -> tuple[int, int, str, str]:
    candidates: list[tuple[int, int, str, str]] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd: int, _param: int) -> bool:
        if user32.IsWindowVisible(hwnd):
            candidate = window_info(int(hwnd))
            if candidate[2].casefold() in PROVIDER_IMAGES["claude"]:
                candidates.append(candidate)
        return True

    user32.EnumWindows(visit, 0)
    if not candidates:
        fail("application_not_running", "Claude Desktop is not running.")
    if len(candidates) != 1:
        fail("ambiguous_application", "More than one Claude Desktop window is open. Keep one window open and retry.")
    return candidates.pop()


def current_claude_session_id() -> str | None:
    root = claude_session_root()
    newest: tuple[float, str] | None = None
    try:
        for directory, _, files in os.walk(root):
            for name in files:
                if not name.startswith("local_") or not name.endswith(".json"):
                    continue
                try:
                    with open(os.path.join(directory, name), "r", encoding="utf-8") as handle:
                        record = json.load(handle)
                    session_id = record.get("sessionId")
                    focused_at = float(record.get("lastFocusedAt") or 0)
                    if (record.get("isArchived") is True or
                            not isinstance(session_id, str) or
                            not re.fullmatch(r"local_[A-Za-z0-9-]{1,64}", session_id)):
                        continue
                    if newest is None or focused_at > newest[0]:
                        newest = (focused_at, session_id)
                except (OSError, ValueError, TypeError, json.JSONDecodeError):
                    continue
    except OSError:
        return None
    return newest[1] if newest else None


def claude_session_root() -> str:
    return os.path.join(os.environ.get("LOCALAPPDATA", ""),
                        "Claude-3p", "claude-code-sessions")


def claude_session_records() -> list[dict]:
    records: list[dict] = []
    try:
        for directory, _, files in os.walk(claude_session_root()):
            for name in files:
                if not name.startswith("local_") or not name.endswith(".json"):
                    continue
                try:
                    with open(os.path.join(directory, name), "r", encoding="utf-8") as handle:
                        record = json.load(handle)
                    session_id = record.get("sessionId")
                    title = record.get("title")
                    cwd = record.get("cwd")
                    if (record.get("isArchived") is True or
                            not isinstance(session_id, str) or
                            not re.fullmatch(r"local_[A-Za-z0-9-]{1,64}", session_id) or
                            not isinstance(title, str) or not title.strip() or
                            not isinstance(cwd, str) or not cwd.strip()):
                        continue
                    records.append({
                        "sessionId": session_id,
                        "title": re.sub(r"\s+", " ", title).strip(),
                        "project": os.path.basename(os.path.normpath(cwd)),
                    })
                except (OSError, ValueError, TypeError, json.JSONDecodeError):
                    continue
    except OSError:
        return []
    return records


def claude_task_button_matches(name: str, title: str) -> bool:
    if name == title:
        return True
    return any(name == prefix + title for prefix in CLAUDE_TASK_STATE_PREFIXES)


def find_claude_sidebar_session_button(window, session_id: str):
    records = claude_session_records()
    target = next((record for record in records if record["sessionId"] == session_id), None)
    if target is None:
        fail("session_not_found", "Claude Desktop no longer has the selected task. Refresh the Watch task list.")
    duplicates = [record for record in records
                  if record["project"] == target["project"] and record["title"] == target["title"]]
    if len(duplicates) != 1:
        fail("ambiguous_session",
             "Claude has duplicate task titles in this project. Rename one task before switching from the Watch.")

    project_names = {record["project"] for record in records}
    current_project = None
    candidates = []
    for descendant in window.descendants():
        info = descendant.element_info
        if info.control_type != "Button" or not isinstance(info.name, str):
            continue
        name = re.sub(r"\s+", " ", info.name).strip()
        if name in project_names:
            current_project = name
            continue
        if current_project == target["project"] and claude_task_button_matches(name, target["title"]):
            candidates.append(descendant)
    if len(candidates) == 1:
        return candidates.pop()
    if len(candidates) > 1:
        fail("ambiguous_session", "Claude shows more than one matching sidebar task. Rename one before retrying.")
    fail("session_not_visible",
         "Claude does not show the selected task in its sidebar. Expand the project and refresh the Watch task list.")


def load_uia():
    global _uia_desktop, _uia_keyboard
    if _uia_desktop is None or _uia_keyboard is None:
        try:
            from pywinauto import Desktop
            from pywinauto import keyboard
        except ImportError:
            fail("uia_unavailable", "Windows UI Automation is unavailable. Install pywinauto and restart the Bridge.")
        _uia_desktop = Desktop
        _uia_keyboard = keyboard
    return _uia_desktop, _uia_keyboard


def claude_uia_window(target: tuple[int, int, str, str]):
    desktop_type, _ = load_uia()
    return desktop_type(backend="uia").window(handle=target[0])


def find_claude_element(window, *, automation_id: str | None = None,
                        control_type: str | None = None, name: str | None = None,
                        timeout_seconds: float = 0.0):
    deadline = time.monotonic() + timeout_seconds
    while True:
        for descendant in window.descendants():
            info = descendant.element_info
            if automation_id is not None and info.automation_id != automation_id:
                continue
            if control_type is not None and info.control_type != control_type:
                continue
            if name is not None and info.name != name:
                continue
            return descendant
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.1)


def claude_palette_open(window) -> bool:
    return find_claude_element(window, automation_id="command-palette-input") is not None


def dismiss_claude_palette(window) -> None:
    global _claude_prompt_cache
    _, keyboard = load_uia()
    if not claude_palette_open(window):
        return
    _claude_prompt_cache = None
    keyboard.send_keys("{ESC}")
    deadline = time.monotonic() + 2.0
    while claude_palette_open(window) and time.monotonic() < deadline:
        time.sleep(0.05)
    if claude_palette_open(window):
        fail("claude_search_open", "Claude Search is still open. Close it and retry.")


def focus_claude_prompt(target: tuple[int, int, str, str]) -> tuple[str, object]:
    try:
        window = claude_uia_window(target)
        window.set_focus()
        dismiss_claude_palette(window)
        prompt = find_claude_element(window, control_type="Edit", name="Prompt", timeout_seconds=8.0)
        if prompt is None:
            fail("target_not_editable", "Claude's prompt input is not available. Open the selected task and retry.")
        prompt.set_focus()
        prompt.click_input()
        if claude_palette_open(window):
            fail("claude_search_open", "Claude Search is still open. Close it and retry.")
        return "Prompt", prompt
    except HelperCommandError:
        raise
    except Exception:
        fail("target_not_editable", "Claude's prompt input is not available. Open the selected task and retry.")


def remember_claude_prompt(session_id: str, target: tuple[int, int, str, str], prompt: object) -> None:
    global _claude_prompt_cache
    _claude_prompt_cache = (session_id, target, time.monotonic(), prompt)


def recent_claude_prompt(target: tuple[int, int, str, str]) -> bool:
    """Reuse only the Prompt that the immediately preceding task check focused."""
    global _claude_prompt_cache
    cached = _claude_prompt_cache
    if cached is None:
        return False
    session_id, cached_target, focused_at, prompt = cached
    if cached_target[:3] != target[:3] or time.monotonic() - focused_at > CLAUDE_PROMPT_CACHE_TTL_SECONDS:
        _claude_prompt_cache = None
        return False
    # The exact HWND prevents cross-application delivery; the persisted current
    # session prevents a same-window task change; keyboard focus prevents a
    # Search palette or another control from silently receiving the paste.
    if current_claude_session_id() != session_id:
        _claude_prompt_cache = None
        return False
    try:
        if not (prompt.is_enabled() and prompt.is_visible() and prompt.has_keyboard_focus()):
            _claude_prompt_cache = None
            return False
    except Exception:
        _claude_prompt_cache = None
        return False
    return True


def focus_claude_session(session_id: str) -> None:
    global _claude_prompt_cache
    _claude_prompt_cache = None
    if not re.fullmatch(r"local_[A-Za-z0-9-]{1,64}", session_id):
        fail("invalid_session", "The Claude Desktop task id is invalid.")
    target = claude_window()

    window = None
    try:
        window = claude_uia_window(target)
        window.set_focus()
        if current_claude_session_id() == session_id:
            _, prompt = focus_claude_prompt(target)
            current = wait_for_frontmost("provider:claude", 2.0)
            remember_claude_prompt(session_id, target, prompt)
            emit(target_result(current))
            return
        dismiss_claude_palette(window)
        item = find_claude_sidebar_session_button(window, session_id)
        try:
            item.click_input()
        except Exception:
            item.invoke()
        deadline = time.monotonic() + 5.0
        while current_claude_session_id() != session_id and time.monotonic() < deadline:
            time.sleep(0.1)
        if current_claude_session_id() != session_id:
            fail("claude_focus_failed", "Claude did not confirm the selected task.")
        _, prompt = focus_claude_prompt(target)
    except HelperCommandError:
        if window is not None:
            try:
                dismiss_claude_palette(window)
            except Exception:
                pass
        raise
    except Exception:
        if window is not None:
            try:
                dismiss_claude_palette(window)
            except Exception:
                pass
        fail("claude_focus_failed", "Windows could not switch the selected Claude Desktop task.")

    time.sleep(0.15)
    current = wait_for_frontmost("provider:claude", 2.0)
    remember_claude_prompt(session_id, target, prompt)
    emit(target_result(current))


def activate(expected: str) -> None:
    if not expected:
        fail("missing_bundle_id", "No application was chosen to receive the text.")
    candidates: list[tuple[int, int, str, str]] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd: int, _param: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        candidate = window_info(int(hwnd))
        if matches(expected, candidate[2], candidate[3], candidate[0], candidate[1]):
            candidates.append(candidate)
        return True

    current = foreground()
    if matches(expected, current[2], current[3], current[0], current[1]):
        emit(target_result(current))
        return
    exact = parse_target(expected)
    if exact:
        if user32.IsWindow(exact[0]):
            candidate = window_info(exact[0])
            if matches(expected, candidate[2], candidate[3], candidate[0], candidate[1]):
                candidates.append(candidate)
    else:
        user32.EnumWindows(visit, 0)
    if not candidates:
        code = "target_closed" if exact else "application_not_running"
        fail(code, "The exact target window is closed or the selected application is not running.")
    if len(candidates) != 1:
        fail("ambiguous_application", "More than one matching window is open. Select the exact task again.")
    target = candidates.pop()
    hwnd, _, _, _ = target
    foreground_thread = user32.GetWindowThreadProcessId(current[0], None)
    target_thread = user32.GetWindowThreadProcessId(hwnd, None)
    current_thread = kernel32.GetCurrentThreadId()
    attached: list[int] = []
    try:
        for thread_id in (foreground_thread, target_thread):
            if thread_id and thread_id != current_thread and thread_id not in attached:
                if user32.AttachThreadInput(current_thread, thread_id, True):
                    attached.append(thread_id)
        user32.ShowWindowAsync(hwnd, 9)
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
        user32.SetFocus(hwnd)
    finally:
        for thread_id in reversed(attached):
            user32.AttachThreadInput(current_thread, thread_id, False)
    time.sleep(0.2)
    after = foreground()
    if not matches(encode_target(target[0], target[1], target[2]), after[2], after[3], after[0], after[1]):
        fail("activation_refused", "Windows did not keep the selected application in front. Click it once and retry.")
    emit(target_result(after))


def process_image_path(pid: int) -> str:
    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return ""
    try:
        size = wintypes.DWORD(32768)
        buf = ctypes.create_unicode_buffer(size.value)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return buf.value
        return ""
    finally:
        kernel32.CloseHandle(handle)


def pipe_server_image(name: str) -> None:
    """Reports which executable is serving a named pipe.

    The Bridge uses this before it speaks to another application's pipe: a pipe
    name is first come, first served, so the name alone does not say who is
    listening. Only the server's image path is reported; nothing is written to
    the pipe, and the handle is closed again at once.
    """
    if not re.fullmatch(r"\\\\\.\\pipe\\[A-Za-z0-9._-]{1,128}", name):
        fail("invalid_pipe", "The pipe name is invalid.")
    # GENERIC_READ, share read/write, OPEN_EXISTING.
    handle = kernel32.CreateFileW(name, 0x80000000, 0x3, None, 3, 0, None)
    if not handle or handle == INVALID_HANDLE_VALUE:
        fail("pipe_unavailable", "The pipe is not available.")
    try:
        pid = wintypes.ULONG(0)
        if not kernel32.GetNamedPipeServerProcessId(handle, ctypes.byref(pid)) or not pid.value:
            fail("pipe_server_unknown", "Windows did not report the pipe's server process.")
        image = process_image_path(int(pid.value))
    finally:
        kernel32.CloseHandle(handle)
    if not image:
        fail("pipe_server_unknown", "Windows did not report the pipe server's executable.")
    emit({"ok": True, "image": image, "pid": int(pid.value)})


def open_url(url: str) -> None:
    if (len(url) > 512 or not re.fullmatch(
            r"(?:codex://threads/[A-Za-z0-9_-]+|claude://resume\?session=[0-9a-fA-F-]{36}|claude://code/continue\?session=local_[A-Za-z0-9-]{1,64})",
            url)):
        fail("invalid_url", "The desktop task link is invalid.")
    result = int(shell32.ShellExecuteW(None, "open", url, None, None, 1))
    if result <= 32:
        fail("open_failed", "Windows could not open the selected desktop task.")
    emit({"ok": True})


def sanitize_paste_text(text: str) -> str:
    """Single-line, control-free text. Mirrors sanitizeDictationText in the Bridge.

    The Bridge already does this before calling the helper. It is repeated here
    because this is the last point before the text becomes keystrokes, and a
    line break or an escape there is a command to the receiving application.
    """
    text = _LINE_BREAKS.sub(" ", text)
    text = _CONTROL_CHARACTERS.sub("", text)
    return text.strip()


def open_clipboard() -> bool:
    # Another process can hold the clipboard for a moment; a short retry is the
    # documented way to deal with that.
    for _ in range(10):
        if user32.OpenClipboard(None):
            return True
        time.sleep(0.02)
    return False


def global_from_bytes(data: bytes) -> int:
    memory = kernel32.GlobalAlloc(GMEM_MOVEABLE, max(1, len(data)))
    if not memory:
        return 0
    pointer = kernel32.GlobalLock(memory)
    if not pointer:
        kernel32.GlobalFree(memory)
        return 0
    if data:
        ctypes.memmove(pointer, data, len(data))
    kernel32.GlobalUnlock(memory)
    return memory


def snapshot_clipboard() -> list[tuple[int, bytes]] | None:
    """Copies every memory-backed clipboard format, or None if it cannot be kept.

    None means "do not restore": the clipboard is then left holding the
    transcript rather than being replaced by an incomplete copy of what the
    user had. An empty list is a real snapshot of an empty clipboard.
    """
    if not open_clipboard():
        return None
    try:
        snapshot: list[tuple[int, bytes]] = []
        total = 0
        clipboard_format = 0
        while True:
            clipboard_format = user32.EnumClipboardFormats(clipboard_format)
            if not clipboard_format:
                break
            if (clipboard_format in CLIPBOARD_HANDLE_FORMATS or
                    0x0080 <= clipboard_format <= 0x008E or 0x0300 <= clipboard_format <= 0x03FF):
                # GDI handles and owner-display formats are not memory blocks.
                # Bitmaps are still preserved through their CF_DIB form.
                continue
            handle = user32.GetClipboardData(clipboard_format)
            if not handle:
                continue
            size = kernel32.GlobalSize(handle)
            if not size:
                continue
            total += size
            if total > CLIPBOARD_SNAPSHOT_MAX_BYTES:
                return None
            pointer = kernel32.GlobalLock(handle)
            if not pointer:
                return None
            try:
                snapshot.append((int(clipboard_format), ctypes.string_at(pointer, size)))
            finally:
                kernel32.GlobalUnlock(handle)
        return snapshot
    finally:
        user32.CloseClipboard()


def restore_clipboard(snapshot: list[tuple[int, bytes]], expected_sequence: int | None = None) -> bool:
    """Puts a snapshot back, unless something else has used the clipboard since."""
    if expected_sequence is not None and user32.GetClipboardSequenceNumber() != expected_sequence:
        return False
    if not open_clipboard():
        return False
    try:
        user32.EmptyClipboard()
        for clipboard_format, data in snapshot:
            memory = global_from_bytes(data)
            if memory and not user32.SetClipboardData(clipboard_format, memory):
                kernel32.GlobalFree(memory)
        return True
    finally:
        user32.CloseClipboard()


def set_clipboard(text: str) -> int:
    """Places text on the clipboard and returns the resulting sequence number."""
    data = ctypes.create_unicode_buffer(text)
    size = ctypes.sizeof(data)
    memory = kernel32.GlobalAlloc(GMEM_MOVEABLE, size)
    if not memory:
        fail("clipboard_write_failed", "Could not allocate clipboard memory. Retry.")
    pointer = kernel32.GlobalLock(memory)
    ctypes.memmove(pointer, ctypes.addressof(data), size)
    kernel32.GlobalUnlock(memory)
    if not open_clipboard():
        kernel32.GlobalFree(memory)
        fail("clipboard_write_failed", "Could not open the Windows clipboard. Retry.")
    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_UNICODETEXT, memory):
            kernel32.GlobalFree(memory)
            fail("clipboard_write_failed", "Could not place text on the Windows clipboard. Retry.")
        # Dictation is borrowed clipboard content: keep it out of the Windows
        # clipboard history and cloud sync. Best effort; the paste does not
        # depend on it.
        exclude = user32.RegisterClipboardFormatW("ExcludeClipboardContentFromMonitorProcessing")
        if exclude:
            marker = global_from_bytes(b"\x00")
            if marker and not user32.SetClipboardData(exclude, marker):
                kernel32.GlobalFree(marker)
    finally:
        user32.CloseClipboard()
    return int(user32.GetClipboardSequenceNumber())


def cancel_pending_clipboard_restore() -> tuple[list[tuple[int, bytes]], int] | None:
    """Takes over a restore that has not run yet: its snapshot and sequence number."""
    global _pending_clipboard_restore
    with _clipboard_lock:
        pending = _pending_clipboard_restore
        _pending_clipboard_restore = None
    if pending is None:
        return None
    timer, snapshot, sequence = pending
    timer.cancel()
    return snapshot, sequence


def schedule_clipboard_restore(snapshot: list[tuple[int, bytes]], sequence: int) -> None:
    """Restores the user's clipboard once the target has had time to read ours.

    A paste is asynchronous in the receiving application. Restoring at once
    makes a slow application paste the previous clipboard instead of the
    transcript, so the restore waits, and it is skipped altogether if the
    clipboard changed in the meantime - the user copied something, and that
    must not be overwritten with older content.
    """
    global _pending_clipboard_restore

    def restore() -> None:
        global _pending_clipboard_restore
        # Held across the restore itself, so a paste that starts now waits and
        # then snapshots the user's content rather than our own transcript.
        with _clipboard_lock:
            if _pending_clipboard_restore is None or _pending_clipboard_restore[0] is not timer:
                return
            _pending_clipboard_restore = None
            try:
                restore_clipboard(snapshot, sequence)
            except Exception:
                pass

    if not _capturing:
        # One-shot invocation: the process is about to exit, so wait here.
        time.sleep(CLIPBOARD_RESTORE_DELAY_SECONDS)
        restore_clipboard(snapshot, sequence)
        return
    timer = threading.Timer(CLIPBOARD_RESTORE_DELAY_SECONDS, restore)
    timer.daemon = True
    with _clipboard_lock:
        _pending_clipboard_restore = (timer, snapshot, sequence)
    timer.start()


def flush_pending_clipboard_restore() -> None:
    """Runs an outstanding restore now; used when the helper is shutting down."""
    pending = cancel_pending_clipboard_restore()
    if pending is not None:
        try:
            restore_clipboard(pending[0], pending[1])
        except Exception:
            pass


def keyboard(key: int, flags: int = 0) -> INPUT:
    return INPUT(INPUT_KEYBOARD, INPUTUNION(ki=KEYBDINPUT(key, 0, flags, 0, 0)))


def send_inputs(events: list[INPUT]) -> None:
    payload = (INPUT * len(events))(*events)
    if user32.SendInput(len(events), ctypes.byref(payload), ctypes.sizeof(INPUT)) != len(events):
        fail("input_denied", "Windows refused the keyboard input. Click the target input and retry.")


def send_paste() -> None:

    events = (INPUT * 4)(
        keyboard(VK_CONTROL),
        keyboard(VK_V),
        keyboard(VK_V, KEYEVENTF_KEYUP),
        keyboard(VK_CONTROL, KEYEVENTF_KEYUP),
    )
    send_inputs(list(events))


def read_stdin_text() -> str:
    if _capturing:
        text = _request_stdin or ""
        if not text:
            fail("input_empty", "There is no text to send.")
        return text
    try:
        text = sys.stdin.buffer.read().decode("utf-8")
    except UnicodeDecodeError:
        fail("input_not_utf8", "Send the text to paste on stdin as UTF-8.")
    if not text:
        fail("input_empty", "There is no text to send.")
    return text


def run_paste(expected: str | None) -> None:
    text = sanitize_paste_text(read_stdin_text())
    if not text:
        fail("input_empty", "There is no text to send.")
    before = require_exact_foreground(expected)
    if before[2].casefold() in PROVIDER_IMAGES["claude"]:
        if recent_claude_prompt(before):
            role, editable = "Prompt", True
        else:
            role, _ = focus_claude_prompt(before)
            editable = True
    else:
        role, editable = require_editable(before)
    # The clipboard is borrowed for the paste, so what the user had on it is
    # snapshotted first and put back afterwards. A restore still waiting from the
    # previous paste holds the user's real content; the clipboard itself holds
    # only our earlier transcript, so that snapshot is carried forward.
    with _clipboard_lock:
        pending = cancel_pending_clipboard_restore()
        if pending is not None and user32.GetClipboardSequenceNumber() == pending[1]:
            snapshot = pending[0]
        else:
            snapshot = snapshot_clipboard()
        sequence = set_clipboard(text)
    try:
        require_exact_foreground(expected)
        send_paste()
        time.sleep(0.25)
        after = require_exact_foreground(expected)
    except BaseException:
        if snapshot is not None:
            schedule_clipboard_restore(snapshot, sequence)
        raise
    emit(target_result(after, characters=len(text), editableFocused=editable, focusedRole=role,
                       clipboardRestore="scheduled" if snapshot is not None else "skipped"))
    if snapshot is not None:
        schedule_clipboard_restore(snapshot, sequence)


def run_backspace(count: int, expected: str | None) -> None:
    if count <= 0 or count > 4000:
        fail("invalid_count", "The number of characters to remove is out of range.")
    target = require_exact_foreground(expected)
    if target[2].casefold() in PROVIDER_IMAGES["claude"]:
        focus_claude_prompt(target)
    else:
        require_editable(target)
    for offset in range(0, count, 128):
        batch = min(128, count - offset)
        send_inputs([event for _ in range(batch)
                     for event in (keyboard(VK_BACK), keyboard(VK_BACK, KEYEVENTF_KEYUP))])
    after = require_exact_foreground(expected)
    emit(target_result(after, removed=count))


def run_clear(expected: str | None) -> None:
    target = require_exact_foreground(expected)
    if target[2].casefold() in PROVIDER_IMAGES["claude"]:
        focus_claude_prompt(target)
    else:
        require_editable(target)
    send_inputs([keyboard(VK_CONTROL), keyboard(VK_A), keyboard(VK_A, KEYEVENTF_KEYUP),
                 keyboard(VK_CONTROL, KEYEVENTF_KEYUP)])
    time.sleep(0.05)
    send_inputs([keyboard(VK_DELETE), keyboard(VK_DELETE, KEYEVENTF_KEYUP)])
    after = require_exact_foreground(expected)
    emit(target_result(after))


def run_enter(expected: str | None) -> None:
    target = require_exact_foreground(expected)
    if target[2].casefold() in PROVIDER_IMAGES["claude"]:
        focus_claude_prompt(target)
    else:
        require_editable(target)
    send_inputs([keyboard(VK_RETURN), keyboard(VK_RETURN, KEYEVENTF_KEYUP)])
    emit(target_result(target))


def dispatch(arguments: list[str]) -> None:
    command = arguments[0] if arguments else ""
    if command == "frontmost":
        timeout_seconds = 2.0
        if len(arguments) > 2:
            try:
                timeout_seconds = min(10.0, max(0.0, int(arguments[2]) / 1000.0))
            except ValueError:
                fail("invalid_timeout", "The foreground wait timeout is invalid.")
        emit(target_result(wait_for_frontmost(
            arguments[1] if len(arguments) > 1 else None, timeout_seconds), trusted=True))
    elif command == "paste":
        run_paste(arguments[1] if len(arguments) > 1 else None)
    elif command == "activate":
        activate(arguments[1] if len(arguments) > 1 else "")
    elif command == "open-url":
        open_url(arguments[1] if len(arguments) > 1 else "")
    elif command == "focus-claude-session":
        focus_claude_session(arguments[1] if len(arguments) > 1 else "")
    elif command == "backspace":
        try:
            count = int(arguments[1]) if len(arguments) > 1 else 0
        except ValueError:
            count = 0
        run_backspace(count, arguments[2] if len(arguments) > 2 else None)
    elif command == "clear":
        run_clear(arguments[1] if len(arguments) > 1 else None)
    elif command == "enter":
        run_enter(arguments[1] if len(arguments) > 1 else None)
    elif command == "pipe-server-image":
        pipe_server_image(arguments[1] if len(arguments) > 1 else "")
    elif command == "check":
        load_uia()
        emit({"trusted": True, "hint": ""})
    else:
        fail("unsupported_command", "Use check, frontmost, activate, open-url, focus-claude-session, paste, backspace, clear or enter.")


def run_server() -> None:
    global _capturing, _captured_output, _request_stdin
    for line in sys.stdin:
        request_id: object = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise ValueError("request must be an object")
            request_id = request.get("id")
            arguments = request.get("args")
            request_stdin = request.get("stdin")
            if (not isinstance(request_id, int) or not isinstance(arguments, list)
                    or not all(isinstance(value, str) for value in arguments)
                    or request_stdin is not None and not isinstance(request_stdin, str)):
                raise ValueError("request fields are invalid")
            if len(arguments) > 4 or any(len(value) > 512 for value in arguments):
                raise ValueError("request arguments are too large")
            if request_stdin is not None and len(request_stdin) > 16000:
                raise ValueError("request stdin is too large")
            _capturing = True
            _captured_output = None
            _request_stdin = request_stdin
            dispatch(arguments)
            if _captured_output is None:
                raise RuntimeError("command returned no result")
            response = {"id": request_id, "exitCode": 0,
                        "stdout": json.dumps(_captured_output, ensure_ascii=False, sort_keys=True),
                        "stderr": ""}
        except HelperCommandError as error:
            response = {"id": request_id, "exitCode": 1, "stdout": "",
                        "stderr": json.dumps({"error": error.code, "hint": error.hint},
                                             ensure_ascii=False)}
        except Exception:
            response = {"id": request_id, "exitCode": 1, "stdout": "",
                        "stderr": json.dumps({"error": "helper_failed",
                                              "hint": "The Windows input helper rejected its request."})}
        finally:
            _capturing = False
            _captured_output = None
            _request_stdin = None
        print(json.dumps(response, ensure_ascii=False, sort_keys=True), flush=True)
    # The Bridge closed the pipe. A restore still on its timer would die with
    # this process and leave the transcript on the clipboard.
    flush_pending_clipboard_restore()


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] == "serve":
        run_server()
        return
    dispatch(sys.argv[1:])


if __name__ == "__main__":
    main()
