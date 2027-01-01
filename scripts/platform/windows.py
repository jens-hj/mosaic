"""Windows driver. Input goes through SendInput, captures come from the composed desktop and
accessibility from a UI Automation client in this process. Needs an interactive session and comtypes."""

import ctypes
from ctypes import wintypes
import re
import subprocess
import time

from driver import Accessibility, Driver, Frame, TIMEOUT_SECONDS

user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)

PER_MONITOR_AWARE_V2 = ctypes.c_void_p(-4)
GWL_STYLE, GWL_EXSTYLE = -16, -20
SWP_NOZORDER, SWP_NOACTIVATE = 0x4, 0x10
INPUT_MOUSE, INPUT_KEYBOARD = 0, 1
KEY_UP = 0x2
MOUSE_MOVE, MOUSE_DOWN, MOUSE_UP, MOUSE_ABSOLUTE = 0x1, 0x2, 0x4, 0x8000
SRCCOPY = 0x00CC0020
KEYS = {"ctrl": 0x11, "shift": 0x10, "Escape": 0x1B, "equal": 0xBB}


class MouseInput(ctypes.Structure):
    _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
                ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]


class KeyboardInput(ctypes.Structure):
    _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]


class InputUnion(ctypes.Union):
    _fields_ = [("mi", MouseInput), ("ki", KeyboardInput)]


class Input(ctypes.Structure):
    _anonymous_ = ("u",)
    _fields_ = [("type", wintypes.DWORD), ("u", InputUnion)]


class BitmapInfo(ctypes.Structure):
    _fields_ = [("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG), ("biHeight", wintypes.LONG),
                ("biPlanes", wintypes.WORD), ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
                ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", wintypes.LONG),
                ("biYPelsPerMeter", wintypes.LONG), ("biClrUsed", wintypes.DWORD), ("biClrImportant", wintypes.DWORD)]


def prototype(library, name, result, *arguments):
    function = getattr(library, name)
    function.restype, function.argtypes = result, arguments


EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
prototype(user32, "SetProcessDpiAwarenessContext", wintypes.BOOL, ctypes.c_void_p)
prototype(user32, "EnumWindows", wintypes.BOOL, EnumProc, wintypes.LPARAM)
prototype(user32, "GetWindowThreadProcessId", wintypes.DWORD, wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
prototype(user32, "GetWindowTextW", ctypes.c_int, wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
prototype(user32, "IsWindowVisible", wintypes.BOOL, wintypes.HWND)
prototype(user32, "GetForegroundWindow", wintypes.HWND)
prototype(user32, "SetForegroundWindow", wintypes.BOOL, wintypes.HWND)
prototype(user32, "GetClientRect", wintypes.BOOL, wintypes.HWND, ctypes.POINTER(wintypes.RECT))
prototype(user32, "ClientToScreen", wintypes.BOOL, wintypes.HWND, ctypes.POINTER(wintypes.POINT))
prototype(user32, "GetWindowLongW", wintypes.LONG, wintypes.HWND, ctypes.c_int)
prototype(user32, "GetDpiForWindow", wintypes.UINT, wintypes.HWND)
prototype(user32, "AdjustWindowRectExForDpi", wintypes.BOOL, ctypes.POINTER(wintypes.RECT),
          wintypes.DWORD, wintypes.BOOL, wintypes.DWORD, wintypes.UINT)
prototype(user32, "SetWindowPos", wintypes.BOOL, wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
          ctypes.c_int, ctypes.c_int, wintypes.UINT)
prototype(user32, "SendInput", wintypes.UINT, wintypes.UINT, ctypes.POINTER(Input), ctypes.c_int)
prototype(user32, "MapVirtualKeyW", wintypes.UINT, wintypes.UINT, wintypes.UINT)
prototype(user32, "VkKeyScanW", ctypes.c_short, wintypes.WCHAR)
prototype(user32, "GetDC", wintypes.HDC, wintypes.HWND)
prototype(user32, "ReleaseDC", ctypes.c_int, wintypes.HWND, wintypes.HDC)
prototype(gdi32, "CreateCompatibleDC", wintypes.HDC, wintypes.HDC)
prototype(gdi32, "CreateDIBSection", wintypes.HBITMAP, wintypes.HDC, ctypes.POINTER(BitmapInfo), wintypes.UINT,
          ctypes.POINTER(ctypes.c_void_p), wintypes.HANDLE, wintypes.DWORD)
prototype(gdi32, "SelectObject", wintypes.HGDIOBJ, wintypes.HDC, wintypes.HGDIOBJ)
prototype(gdi32, "BitBlt", wintypes.BOOL, wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
          wintypes.HDC, ctypes.c_int, ctypes.c_int, wintypes.DWORD)
prototype(gdi32, "GdiFlush", wintypes.BOOL)
prototype(gdi32, "DeleteObject", wintypes.BOOL, wintypes.HGDIOBJ)
prototype(gdi32, "DeleteDC", wintypes.BOOL, wintypes.HDC)


def succeed(result):
    if not result:
        raise ctypes.WinError(ctypes.get_last_error())
    return result


# Without this, Windows would scale the coordinates and captures of this process.
succeed(user32.SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2))


def send(*inputs):
    array = (Input * len(inputs))(*inputs)
    if user32.SendInput(len(inputs), array, ctypes.sizeof(Input)) != len(inputs):
        raise ctypes.WinError(ctypes.get_last_error())


def key_input(code, flags=0):
    return Input(INPUT_KEYBOARD, ki=KeyboardInput(code, user32.MapVirtualKeyW(code, 0), flags, 0, 0))


def chord(codes):
    send(*[key_input(c) for c in codes], *[key_input(c, KEY_UP) for c in reversed(codes)])


def capture(x, y, width, height):
    """Top-down BGRA8 pixels of the desktop as the compositor shows it. The pointer is not part of it."""
    screen = succeed(user32.GetDC(None))
    memory = succeed(gdi32.CreateCompatibleDC(screen))
    info = BitmapInfo(ctypes.sizeof(BitmapInfo), width, -height, 1, 32)
    bits = ctypes.c_void_p()
    bitmap = succeed(gdi32.CreateDIBSection(screen, ctypes.byref(info), 0, ctypes.byref(bits), None, 0))
    previous = gdi32.SelectObject(memory, bitmap)
    try:
        succeed(gdi32.BitBlt(memory, 0, 0, width, height, screen, x, y, SRCCOPY))
        gdi32.GdiFlush()
        return ctypes.string_at(bits, width * height * 4)
    finally:
        gdi32.SelectObject(memory, previous)
        gdi32.DeleteObject(bitmap)
        gdi32.DeleteDC(memory)
        user32.ReleaseDC(None, screen)


class Windows(Driver):
    # The software adapter can take more than a second for a frame that needs new pipelines.
    REST_SECONDS = 2.0

    def start(self, binary, args, env):
        self.pressed = False
        self.process = subprocess.Popen([str(binary), *map(str, args)], env=env)

    def find_window(self, title):
        deadline = time.monotonic() + TIMEOUT_SECONDS
        while not (found := self.visible_window(title)):
            self.assert_running()
            if time.monotonic() > deadline:
                raise RuntimeError(f"no visible window matches {title!r}")
            time.sleep(0.05)
        self.window = found
        self.place(*self.client_size())
        while user32.GetForegroundWindow() != self.window:
            if time.monotonic() > deadline:
                raise RuntimeError(f"{title!r} did not become the foreground window")
            user32.SetForegroundWindow(self.window)
            time.sleep(0.05)

    def visible_window(self, title):
        found = []

        def visit(window, _):
            owner = wintypes.DWORD()
            user32.GetWindowThreadProcessId(window, ctypes.byref(owner))
            if owner.value == self.process.pid and user32.IsWindowVisible(window):
                text = ctypes.create_unicode_buffer(512)
                user32.GetWindowTextW(window, text, len(text))
                if re.search(title, text.value):
                    found.append(window)
            return True

        user32.EnumWindows(EnumProc(visit), 0)
        return found[0] if found else None

    def assert_running(self):
        if self.process.poll() is not None:
            raise RuntimeError(f"app exited with {self.process.returncode}")

    def client_size(self):
        rect = wintypes.RECT()
        succeed(user32.GetClientRect(self.window, ctypes.byref(rect)))
        return rect.right, rect.bottom

    def origin(self):
        point = wintypes.POINT(0, 0)
        succeed(user32.ClientToScreen(self.window, ctypes.byref(point)))
        return point.x, point.y

    def place(self, width, height):
        """Puts a client area of this size into the top left corner of the screen, below the title bar."""
        rect = wintypes.RECT(0, 0, width, height)
        style = user32.GetWindowLongW(self.window, GWL_STYLE) & 0xFFFFFFFF
        extended = user32.GetWindowLongW(self.window, GWL_EXSTYLE) & 0xFFFFFFFF
        dpi = user32.GetDpiForWindow(self.window)
        succeed(user32.AdjustWindowRectExForDpi(ctypes.byref(rect), style, False, extended, dpi))
        succeed(user32.SetWindowPos(self.window, None, rect.left, 0, rect.right - rect.left,
                                    rect.bottom - rect.top, SWP_NOZORDER | SWP_NOACTIVATE))

    def wait(self, seconds):
        return self.process.wait(timeout=seconds)

    def close(self):
        if self.process.poll() is None:
            self.process.kill()
            self.wait(5)
        # Input is global. A button that stays down would swallow the next scenario's first click.
        if self.pressed:
            self.button(False)

    def key(self, key):
        chord([KEYS.get(name) or user32.VkKeyScanW(name) & 0xFF for name in key.split("+")])

    def move(self, x, y):
        left, top = self.origin()
        width, height = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
        # Absolute coordinates span the primary screen from 0 to 65536. Round up into the pixel.
        dx, dy = -(-(left + x) * 65536 // width), -(-(top + y) * 65536 // height)
        send(Input(INPUT_MOUSE, mi=MouseInput(dx, dy, 0, MOUSE_MOVE | MOUSE_ABSOLUTE, 0, 0)))

    def button(self, down):
        self.pressed = down
        send(Input(INPUT_MOUSE, mi=MouseInput(0, 0, 0, MOUSE_DOWN if down else MOUSE_UP, 0, 0)))

    def type(self, text):
        for character in text:
            scan = user32.VkKeyScanW(character)
            if scan == -1:
                raise ValueError(f"the keyboard layout has no {character!r}")
            chord([KEYS["shift"], scan & 0xFF] if scan & 0x100 else [scan & 0xFF])

    def resize(self, width, height):
        self.place(width, height)

    def screenshot(self):
        self.assert_running()
        width, height = self.client_size()
        return Frame(width, height, capture(*self.origin(), width, height))

    def accessibility(self):
        return UiAutomation(self)


class UiAutomation(Accessibility):
    BUTTON = 50000
    INVOKE = 10000
    SUBTREE = 7

    def __init__(self, app):
        self.app = app
        self.reconnect()

    def reconnect(self):
        """A new client has no cached elements, so it asks the window for its provider again."""
        import comtypes.client
        self.api = comtypes.client.GetModule("UIAutomationCore.dll")
        self.client = comtypes.client.CreateObject(self.api.CUIAutomation._reg_clsid_, interface=self.api.IUIAutomation)

    def snapshot(self):
        root = self.client.ElementFromHandle(self.app.window)
        found = root.FindAll(self.SUBTREE, self.client.CreateTrueCondition())
        elements = [found.GetElement(i) for i in range(found.Length)]
        return {element.CurrentName: element for element in elements if element.CurrentName}

    def names(self):
        return self.snapshot().keys()

    def wait_for(self, name):
        end, names = time.monotonic() + 10, {}
        while time.monotonic() < end:
            self.app.assert_running()
            names = self.snapshot()
            if element := names.get(name):
                return element
            time.sleep(0.1)
        raise AssertionError(f"missing {name!r} in UI Automation tree {sorted(names)}")

    def assert_button(self, button):
        assert button.CurrentControlType == self.BUTTON, button.CurrentControlType
        r = button.CurrentBoundingRectangle
        left, top = self.app.origin()
        bounds = r.left - left, r.top - top, r.right - r.left, r.bottom - r.top
        width, height = self.app.client_size()
        assert bounds[2] > 0 and bounds[3] > 0, bounds
        assert 0 <= bounds[0] <= width - bounds[2] and 0 <= bounds[1] <= height - bounds[3], bounds
        return bounds

    def activate(self, button):
        pattern = button.GetCurrentPattern(self.INVOKE)
        assert pattern, "no Invoke pattern"
        pattern.QueryInterface(self.api.IUIAutomationInvokePattern).Invoke()
