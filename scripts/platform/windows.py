"""Windows driver. Input goes through SendInput, captures come from the composed desktop and
accessibility from a UI Automation client in this process. Needs an interactive session and comtypes."""

from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import time

from driver import Accessibility, Driver, Frame, TIMEOUT_SECONDS

user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)

PER_MONITOR_AWARE_V2 = ctypes.c_void_p(-4)
SWP_NOZORDER, SWP_NOACTIVATE = 0x4, 0x10
INPUT_MOUSE, INPUT_KEYBOARD = 0, 1
KEY_UP = 0x2
MOUSE_MOVE, MOUSE_DOWN, MOUSE_UP, MOUSE_ABSOLUTE = 0x1, 0x2, 0x4, 0x8000
SRCCOPY = 0x00CC0020
SW_MINIMIZE, SW_RESTORE = 6, 9
GUI_INMOVESIZE = 0x2
DM_PELSWIDTH, DM_PELSHEIGHT = 0x80000, 0x100000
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


class GuiThreadInfo(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("flags", wintypes.DWORD), ("active", wintypes.HWND),
                ("focus", wintypes.HWND), ("capture", wintypes.HWND), ("others", wintypes.HWND * 3), ("caret", wintypes.RECT)]


class DisplayMode(ctypes.Structure):
    """DEVMODEW. Only the fields up to the resolution have a name here."""
    _fields_ = [("dmDeviceName", wintypes.WCHAR * 32), ("dmSpecVersion", wintypes.WORD),
                ("dmDriverVersion", wintypes.WORD), ("dmSize", wintypes.WORD), ("dmDriverExtra", wintypes.WORD),
                ("dmFields", wintypes.DWORD), ("position", ctypes.c_byte * 26), ("dmFormName", wintypes.WCHAR * 32),
                ("dmLogPixels", wintypes.WORD), ("dmBitsPerPel", wintypes.DWORD), ("dmPelsWidth", wintypes.DWORD),
                ("dmPelsHeight", wintypes.DWORD), ("rest", wintypes.DWORD * 10)]


def prototype(library, name, result, *arguments):
    function = getattr(library, name)
    function.restype, function.argtypes = result, arguments


EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
prototype(user32, "SetProcessDpiAwarenessContext", wintypes.BOOL, ctypes.c_void_p)
prototype(user32, "EnumWindows", wintypes.BOOL, EnumProc, wintypes.LPARAM)
prototype(user32, "GetWindowThreadProcessId", wintypes.DWORD, wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
prototype(user32, "GetWindowTextW", ctypes.c_int, wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
prototype(user32, "IsWindowVisible", wintypes.BOOL, wintypes.HWND)
prototype(user32, "IsIconic", wintypes.BOOL, wintypes.HWND)
prototype(user32, "ShowWindow", wintypes.BOOL, wintypes.HWND, ctypes.c_int)
prototype(user32, "GetForegroundWindow", wintypes.HWND)
prototype(user32, "SetForegroundWindow", wintypes.BOOL, wintypes.HWND)
prototype(user32, "GetClientRect", wintypes.BOOL, wintypes.HWND, ctypes.POINTER(wintypes.RECT))
prototype(user32, "GetWindowRect", wintypes.BOOL, wintypes.HWND, ctypes.POINTER(wintypes.RECT))
prototype(user32, "GetGUIThreadInfo", wintypes.BOOL, wintypes.DWORD, ctypes.POINTER(GuiThreadInfo))
prototype(user32, "ClientToScreen", wintypes.BOOL, wintypes.HWND, ctypes.POINTER(wintypes.POINT))
prototype(user32, "GetDpiForWindow", wintypes.UINT, wintypes.HWND)
prototype(user32, "SetWindowPos", wintypes.BOOL, wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
          ctypes.c_int, ctypes.c_int, wintypes.UINT)
prototype(user32, "SendInput", wintypes.UINT, wintypes.UINT, ctypes.POINTER(Input), ctypes.c_int)
prototype(user32, "MapVirtualKeyW", wintypes.UINT, wintypes.UINT, wintypes.UINT)
prototype(user32, "VkKeyScanW", ctypes.c_short, wintypes.WCHAR)
prototype(user32, "GetDC", wintypes.HDC, wintypes.HWND)
prototype(user32, "ReleaseDC", ctypes.c_int, wintypes.HWND, wintypes.HDC)
prototype(user32, "EnumDisplaySettingsW", wintypes.BOOL, wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(DisplayMode))
prototype(user32, "ChangeDisplaySettingsW", wintypes.LONG, ctypes.POINTER(DisplayMode), wintypes.DWORD)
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


@contextmanager
def desktop(width, height):
    """A primary screen of at least this size. The runner starts with 1024x768."""
    mode = DisplayMode(dmSize=ctypes.sizeof(DisplayMode))
    succeed(user32.EnumDisplaySettingsW(None, 0xFFFFFFFF, ctypes.byref(mode)))
    if mode.dmPelsWidth >= width and mode.dmPelsHeight >= height:
        yield
        return
    mode.dmPelsWidth, mode.dmPelsHeight, mode.dmFields = width, height, DM_PELSWIDTH | DM_PELSHEIGHT
    if result := user32.ChangeDisplaySettingsW(ctypes.byref(mode), 0):
        raise RuntimeError(f"no {width}x{height} display mode, status {result}")
    try:
        yield
    finally:
        user32.ChangeDisplaySettingsW(None, 0)


# The choices of the scale setting in Windows, which its API counts from the recommended one.
SCALES = (100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500)


def display_config(kind, source, size, *values):
    """The scale requests are the undocumented ones behind the slider in the Settings app."""
    packet = ctypes.create_string_buffer(struct.pack("=iI12s", kind, size, source) + struct.pack(f"={len(values)}i", *values), size)
    call = user32.DisplayConfigSetDeviceInfo if values else user32.DisplayConfigGetDeviceInfo
    if result := call(packet):
        raise ctypes.WinError(result)
    return struct.unpack_from(f"={(size - 20) // 4}i", packet, 20)


@contextmanager
def display_scale(percent):
    """Changes the scale of the primary screen for running programs too, as the Settings app does."""
    paths, modes = wintypes.UINT(), wintypes.UINT()
    active = 2
    if result := user32.GetDisplayConfigBufferSizes(active, ctypes.byref(paths), ctypes.byref(modes)):
        raise ctypes.WinError(result)
    path, mode = (ctypes.create_string_buffer(size * count.value) for size, count in ((72, paths), (64, modes)))
    if result := user32.QueryDisplayConfig(active, ctypes.byref(paths), path, ctypes.byref(modes), mode, None):
        raise ctypes.WinError(result)
    source = path.raw[:12]  # The adapter's LUID and the source's ID.
    lowest, before, highest = display_config(-3, source, 32)
    wanted = SCALES.index(percent) + lowest
    if wanted > highest:
        raise RuntimeError(f"the screen allows at most {SCALES[highest - lowest]}%")
    display_config(-4, source, 24, wanted)
    try:
        yield
    finally:
        display_config(-4, source, 24, before)


def powershell(command, **options):
    return subprocess.run(["powershell", "-NoProfile", "-Command", command], check=True, timeout=60,
                          stdout=subprocess.PIPE, text=True, **options).stdout


def pasteboard(text):
    copied = powershell("Get-Clipboard -Raw").rstrip("\r\n")
    assert copied == text, f"the clipboard has {copied!r} instead of the typed selection"
    powershell("Set-Clipboard -Value $env:MOSAIC_TEXT", env=dict(os.environ, MOSAIC_TEXT=text))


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
        self.focus(deadline)

    def focus(self, deadline):
        while user32.GetForegroundWindow() != self.window:
            if time.monotonic() > deadline:
                raise RuntimeError("the app did not become the foreground window")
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

    def scale(self):
        return user32.GetDpiForWindow(self.window) / 96

    def origin(self):
        point = wintypes.POINT(0, 0)
        succeed(user32.ClientToScreen(self.window, ctypes.byref(point)))
        return point.x, point.y

    def place(self, width, height):
        """Puts a client area of this many pixels into the top left corner of the screen, below the title bar."""
        rect = wintypes.RECT()
        succeed(user32.GetWindowRect(self.window, ctypes.byref(rect)))
        inner_width, inner_height = self.client_size()
        frame_width, frame_height = rect.right - rect.left - inner_width, rect.bottom - rect.top - inner_height
        succeed(user32.SetWindowPos(self.window, None, rect.left - self.origin()[0], 0, width + frame_width,
                                    height + frame_height, SWP_NOZORDER | SWP_NOACTIVATE))

    def minimize(self):
        user32.ShowWindow(self.window, SW_MINIMIZE)
        deadline = time.monotonic() + TIMEOUT_SECONDS
        while not user32.IsIconic(self.window):
            if time.monotonic() > deadline:
                raise RuntimeError("the window did not minimize")
            time.sleep(0.05)

    def restore(self):
        user32.ShowWindow(self.window, SW_RESTORE)
        self.focus(time.monotonic() + TIMEOUT_SECONDS)

    def gui_thread(self):
        info = GuiThreadInfo(cbSize=ctypes.sizeof(GuiThreadInfo))
        succeed(user32.GetGUIThreadInfo(user32.GetWindowThreadProcessId(self.window, None), ctypes.byref(info)))
        return info

    def moving(self):
        """Whether Windows is moving the window with the pointer."""
        return bool(self.gui_thread().flags & GUI_INMOVESIZE)

    def drag_window(self, start, by, patience):
        """Drags from a point, once the app starts to move its window or patience ends. Returns how far it moved."""
        left, top = self.origin()
        x, y = left + start[0], top + start[1]
        self.move_to(x, y)
        self.button(True)
        deadline = time.monotonic() + patience
        while not self.moving() and time.monotonic() < deadline:
            time.sleep(0.02)
        for step in range(1, 5):
            # The window takes its origin along, so aim at the screen.
            self.move_to(x + by[0] * step // 4, y + by[1] * step // 4)
            time.sleep(0.1)
        self.button(False)
        # An app captures the mouse until it handles the release. The next press would skip the title bar.
        deadline = time.monotonic() + TIMEOUT_SECONDS
        while self.moving() or self.gui_thread().capture:
            assert time.monotonic() < deadline, "the app keeps the mouse after its release"
            time.sleep(0.02)
        now = self.origin()
        return now[0] - left, now[1] - top

    def modules(self):
        names = json.loads(powershell(f"ConvertTo-Json @((Get-Process -Id {self.process.pid}).Modules.FileName)"))
        return [Path(name) for name in names]

    def open_url(self):
        """The default HTTPS handler has to start with the address of the probe's link."""
        handlers = ("@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and "
                    "$_.CommandLine -like '*https://example.org/*' }).ProcessId")
        assert not powershell(handlers).split()
        tree = self.accessibility()
        tree.activate(tree.wait_for("Open link"))
        deadline = time.monotonic() + TIMEOUT_SECONDS
        while not (found := powershell(handlers).split()):
            if time.monotonic() > deadline:
                raise RuntimeError("open_url did not start the default HTTPS handler")
        for process in found:
            subprocess.run(["taskkill", "/F", "/T", "/PID", process], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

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
        scale = self.scale()
        self.move_to(left + round(x * scale), top + round(y * scale))

    def move_to(self, x, y):
        """Screen pixels."""
        width, height = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
        # Absolute coordinates span the primary screen from 0 to 65536. Round up into the pixel.
        dx, dy = -(-x * 65536 // width), -(-y * 65536 // height)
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
        scale = self.scale()
        self.place(round(width * scale), round(height * scale))

    def screenshot(self):
        self.assert_running()
        width, height = self.client_size()
        return Frame(width, height, capture(*self.origin(), width, height))

    def accessibility(self):
        return UiAutomation(self)


class UiAutomation(Accessibility):
    BUTTON = 50000
    SLIDER = 50015
    INVOKE = 10000
    RANGE_VALUE = 10003
    SUBTREE = 7

    def __init__(self, app):
        self.app = app
        self.reconnect()

    def reconnect(self):
        """A new client has no cached elements, so it asks the window for its provider again."""
        import comtypes.client
        self.api = comtypes.client.GetModule("UIAutomationCore.dll")
        self.client = comtypes.client.CreateObject(self.api.CUIAutomation._reg_clsid_, interface=self.api.IUIAutomation)

    def elements(self):
        root = self.client.ElementFromHandle(self.app.window)
        found = root.FindAll(self.SUBTREE, self.client.CreateTrueCondition())
        return [found.GetElement(i) for i in range(found.Length)]

    def snapshot(self):
        return {element.CurrentName: element for element in self.elements() if element.CurrentName}

    def sliders(self):
        """The minimum, value and maximum of every slider."""
        patterns = [element.GetCurrentPattern(self.RANGE_VALUE).QueryInterface(self.api.IUIAutomationRangeValuePattern)
                    for element in self.elements() if element.CurrentControlType == self.SLIDER]
        return [(slider.CurrentMinimum, slider.CurrentValue, slider.CurrentMaximum) for slider in patterns]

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


def title_bars(apps, bins):
    """R-PLT-02: a drag on a title bar moves the window by its distance, and one on its controls does not."""
    by = 64, 40
    for name, title, bar, control in apps:
        with Windows.launch(bins / f"{name}.exe", title) as app:
            # The regions follow the first layout, which may come after the window.
            deadline = time.monotonic() + TIMEOUT_SECONDS
            while (moved := app.drag_window(bar, by, 5)) == (0, 0):
                assert time.monotonic() < deadline, f"{name}: the title bar does not move the window"
            assert moved == by, f"{name}: the title bar moved the window by {moved} instead of {by}"
            assert app.drag_window(control, by, 3) == (0, 0), f"{name}: a control moves the window"
            moved = app.drag_window(bar, by, 5)
            assert moved == by, f"{name}: the title bar then moved the window by {moved} instead of {by}"


def minimize(bins, shots):
    """The count and the picture survive minimizing and restoring."""
    with Windows.launch(bins / "counter_mosaic.exe", "Counter", shots) as app:
        app.click(405, 400)
        app.move(8, 490)
        before = app.settled("minimize-before")
        app.minimize()
        time.sleep(1)
        app.assert_running()
        app.restore()
        assert app.settled("minimize-restored").pixels == before.pixels, "restoring changed the window"


def scaling(bins, shots, counter_frame, counter_click, accessibility):
    """Apps keep their logical size, content, input and minimum size when the scale of the screen changes."""
    def client(app, expected):
        deadline = time.monotonic() + TIMEOUT_SECONDS
        while app.client_size() != expected:
            assert time.monotonic() < deadline, f"the client area is {app.client_size()}, not {expected}"
            time.sleep(0.05)

    with Windows.launch(bins / "counter_mosaic.exe", "Counter", shots) as app:
        app.move(8, 490)
        before = app.settled("scale-100")
        counter_frame(before, 1)
        with display_scale(150):
            client(app, (960, 780))
            app.move(8, 490)
            counter_frame(app.settled("scale-150"), 1.5)
            app.click(405, 400)
            app.move(8, 490)
            counter_frame(app.settled("scale-150-clicked"), 1.5)
        client(app, (640, 520))
        app.move(8, 490)
        after = app.settled("scale-100-again")
        counter_frame(after, 1)
        assert after.pixels != before.pixels, "the click at 150% did not count"
    with Windows.launch(bins / "music_app.exe", "Vesper", shots) as app:
        app.settled("minimum-100")
        app.resize(300, 300)
        client(app, (720, 560))
        with display_scale(150):
            client(app, (1080, 840))
            app.settled("minimum-150")
            app.resize(300, 300)
            time.sleep(0.5)
            client(app, (1080, 840))
        client(app, (720, 560))
    with display_scale(150):
        counter_click(Windows, bins, None, 1.5)
        accessibility(Windows, bins / "counter_mosaic.exe")


def slider_values(bins):
    with Windows.launch(bins / "glass_mosaic.exe", "Dynamic refracting glass studio") as app:
        tree = app.accessibility()
        tree.wait_for("Bezel width (18.5 px)")
        sliders = tree.sliders()
        print("UI Automation sliders", sliders)
        assert sliders[0] == (4, 18.5, 36), "the first slider has the wrong range"
        assert [(low, high) for low, _, high in sliders[1:3]] == [(2, 28), (0, 18)], "a slider has the wrong range"
        assert all(low <= value <= high for low, value, high in sliders), "a slider is out of its range"


def d3d12_examples(bins):
    """Every example draws on the pinned software adapter with DXC."""
    for source in sorted(Path("examples").glob("*/main.blood")):
        name = source.parent.name
        result = subprocess.run([bins / f"{name}.exe", "--frames", "5"], timeout=90, stderr=subprocess.PIPE, text=True,
                                env=dict(os.environ, MOSAIC_WGPU_LOG="1"))
        adapter = "adapter=Microsoft Basic Render Driver driver= backend=4"
        if result.returncode or adapter not in result.stderr or "error" in result.stderr.lower():
            raise RuntimeError(f"{name} exited with {result.returncode}: {result.stderr}")
        print(f"ok {name}, 5 frames on", result.stderr.strip(), flush=True)
    with Windows.launch(bins / "counter_mosaic.exe", "Counter") as app:
        app.settled("modules")
        loaded = {path.name.lower(): path for path in app.modules()}
        warp = Path(os.environ["MOSAIC_WARP_DLL"])
        assert loaded["d3d10warp.dll"].samefile(warp), f"{loaded['d3d10warp.dll']} instead of {warp}"
        assert "dxcompiler.dll" in loaded, "DXC is missing"
