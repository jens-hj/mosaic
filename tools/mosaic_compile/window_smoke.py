"""Window scenarios for the `.mosaic` examples, driven through Xvfb and xdotool.

usage: nix develop -c python3 tools/mosaic_compile/window_smoke.py [BIN_DIR] [--shots DIR]

BIN_DIR (default `build`) holds the built `counter_mosaic`, `glass_mosaic`, `music_app`,
`dashboard_app` and `text_editor_app`.
"""

import argparse
import ctypes
import os
import struct
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path

# Set inside `xvfb-run` to the folder where the X server keeps its pixels.
PIXELS = "MOSAIC_SMOKE_PIXELS"
SETTLE_SECONDS = 0.6
TIMEOUT_SECONDS = 20


class Frame:
    """One picture of the screen, read from the file Xvfb keeps its pixels in."""

    def __init__(self, path):
        data = Path(path).read_bytes()
        head = struct.unpack(">25I", data[:100])
        self.width, self.height, self.stride = head[4], head[5], head[12]
        if head[11] != 32:
            raise ValueError(f"expected 32 bits per pixel, got {head[11]}")
        self.pixels = data[head[0] + 12 * head[19] :]

    def crop(self, box):
        x, y, w, h = box
        return b"".join(self.pixels[r * self.stride + 4 * x : r * self.stride + 4 * (x + w)] for r in range(y, y + h))

    def save_png(self, path):
        rows = bytearray()
        for y in range(self.height):
            row = self.pixels[y * self.stride : y * self.stride + 4 * self.width]
            rgb = bytearray(3 * self.width)
            rgb[0::3], rgb[1::3], rgb[2::3] = row[2::4], row[1::4], row[0::4]
            rows += b"\0" + rgb

        def chunk(kind, body):
            return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))

        size = struct.pack(">IIBBBBB", self.width, self.height, 8, 2, 0, 0, 0)
        body = zlib.compress(bytes(rows), 1)
        Path(path).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", size) + chunk(b"IDAT", body) + chunk(b"IEND", b""))


class App:
    """A running example."""

    def __init__(self, binary, title, shots):
        self.binary, self.title, self.shots = Path(binary), title, shots

    def __enter__(self):
        self.process = subprocess.Popen([str(self.binary)])
        self.window = self.xdotool("search", "--sync", "--onlyvisible", "--limit", "1", "--name", self.title)
        self.xdotool("windowmove", self.window, "0", "0")
        self.xdotool("windowfocus", "--sync", self.window)
        return self

    def __exit__(self, *_):
        self.process.terminate()
        self.process.wait()

    def xdotool(self, *args):
        run = subprocess.run(["xdotool", *args], capture_output=True, text=True, timeout=TIMEOUT_SECONDS)
        if run.returncode != 0:
            raise RuntimeError(f"xdotool {' '.join(args)}: {run.stderr.strip()}")
        return run.stdout.strip()

    def frame(self):
        return Frame(Path(os.environ[PIXELS]) / "Xvfb_screen0")

    def settled(self, name):
        """The picture once it has stayed the same for a while."""
        deadline = time.monotonic() + TIMEOUT_SECONDS
        last, since = self.frame(), time.monotonic()
        while time.monotonic() - since < SETTLE_SECONDS:
            if time.monotonic() > deadline:
                raise RuntimeError(f"{name}: the window never came to rest")
            if self.process.poll() is not None:
                raise RuntimeError(f"{name}: the app exited with {self.process.returncode}")
            time.sleep(0.05)
            now = self.frame()
            if now.pixels != last.pixels:
                last, since = now, time.monotonic()
        if self.shots:
            last.save_png(self.shots / f"{name}.png")
        return last

    def move(self, x, y):
        self.xdotool("mousemove", "--window", self.window, str(x), str(y))


def check(ok, message):
    if not ok:
        raise AssertionError(message)


def slider_drag(bins, shots):
    """R-WIN-01: a held slider keeps following the pointer after its first change."""
    # "Bezel width (18.5 px)" above the slider, clear of the pointer.
    label = (700, 160, 160, 16)
    with App(bins / "glass_mosaic", "Dynamic refracting glass studio", shots) as app:
        start = app.settled("glass-0-start")
        app.move(1010, 207)
        app.xdotool("mousedown", "1")
        pressed = app.settled("glass-1-pressed")
        check(pressed.crop(label) != start.crop(label), "pressing the slider did not change its value")
        app.move(915, 207)
        moved = app.settled("glass-2-moved")
        check(moved.crop(label) != pressed.crop(label), "the slider stopped following after its first change")
        app.move(820, 207)
        again = app.settled("glass-3-moved-again")
        check(again.crop(label) != moved.crop(label), "the slider stopped following after its second change")
        app.xdotool("mouseup", "1")
        app.move(1010, 207)
        released = app.settled("glass-4-released")
        check(released.crop(label) == again.crop(label), "the slider followed the pointer after its release")


def counter_zoom(bins, shots):
    """R-WIN-02: Ctrl+= zooms the window and leaves the count alone."""
    window = (0, 0, 640, 520)
    with App(bins / "counter_mosaic", "Counter", shots) as app:
        start = app.settled("counter-0-start")
        app.xdotool("key", "ctrl+equal")
        zoomed = app.settled("counter-1-zoomed")
        check(zoomed.crop(window) != start.crop(window), "Ctrl+= did not zoom")
        app.xdotool("key", "ctrl+0")
        unzoomed = app.settled("counter-2-unzoomed")
        check(unzoomed.crop(window) == start.crop(window), "Ctrl+= changed the count")
        app.xdotool("key", "equal")
        counted = app.settled("counter-3-counted")
        check(counted.crop(window) != start.crop(window), "= did not count")


class MoveRequests:
    """Counts the requests to move a window that apps send to the window manager."""

    CLIENT_MESSAGE = 33
    EVENT_MASK = 1 << 11
    SUBSTRUCTURE_NOTIFY = 1 << 19

    def __init__(self):
        self.xcb = ctypes.CDLL("libxcb.so.1")
        self.free = ctypes.CDLL(None).free
        self.free.argtypes = [ctypes.c_void_p]
        for name in ("xcb_connect", "xcb_get_setup", "xcb_poll_for_event", "xcb_intern_atom_reply"):
            getattr(self.xcb, name).restype = ctypes.c_void_p
        self.connection = ctypes.c_void_p(self.xcb.xcb_connect(None, None))
        if self.xcb.xcb_connection_has_error(self.connection):
            raise RuntimeError("no X connection")
        name = b"_NET_WM_MOVERESIZE"
        cookie = self.xcb.xcb_intern_atom(self.connection, 0, len(name), name)
        reply = self.xcb.xcb_intern_atom_reply(self.connection, cookie, None)
        self.atom = struct.unpack_from("=I", ctypes.string_at(reply, 12), 8)[0]
        self.free(reply)
        mask = ctypes.c_uint32(self.SUBSTRUCTURE_NOTIFY)
        self.xcb.xcb_change_window_attributes(self.connection, self.root(), self.EVENT_MASK, ctypes.byref(mask))
        self.xcb.xcb_flush(self.connection)

    def root(self):
        """The first screen of the setup, which follows the vendor name and the pixmap formats."""
        setup = self.xcb.xcb_get_setup(self.connection)
        head = ctypes.string_at(setup, 40)
        vendor, formats = struct.unpack_from("=H", head, 24)[0], head[29]
        return struct.unpack("=I", ctypes.string_at(setup + 40 + (vendor + 3) // 4 * 4 + 8 * formats, 4))[0]

    def take(self, seconds):
        """The number of requests until the first one, or until the time is up."""
        end, count = time.monotonic() + seconds, 0
        while not count and time.monotonic() < end:
            while event := self.xcb.xcb_poll_for_event(self.connection):
                data = ctypes.string_at(event, 32)
                self.free(event)
                count += data[0] & 0x7F == self.CLIENT_MESSAGE and struct.unpack_from("=I", data, 8)[0] == self.atom
            time.sleep(0.02)
        return count


def title_bars(bins, shots):
    """R-PLT-02: a press on a title bar moves the window, and one on its controls does not."""
    for name, title, bar, control in (
        ("music_app", "Vesper", (200, 75), (650, 80)),
        ("dashboard_app", "Relay", (450, 49), (810, 49)),
        ("text_editor_app", "Nocturne", (640, 19), (1220, 19)),
    ):
        with App(bins / name, title, shots) as app:
            moves = MoveRequests()

            def press(point):
                app.move(*point)
                app.xdotool("mousedown", "1")
                app.xdotool("mouseup", "1")

            # The regions follow the first layout, which may come after the window.
            deadline = time.monotonic() + TIMEOUT_SECONDS
            press(bar)
            while not moves.take(0.5):
                check(time.monotonic() < deadline, f"{name}: the title bar does not move the window")
                press(bar)
            # A slow start answers several presses at once.
            while moves.take(0.5): pass
            press(control)
            check(not moves.take(0.5), f"{name}: a control moves the window")
            press(bar)
            check(moves.take(5), f"{name}: the title bar stopped moving the window")


def run_in_xvfb():
    """Runs this script again on an X server of its own."""
    with tempfile.TemporaryDirectory() as pixels:
        env = dict(os.environ, SDL_VIDEODRIVER="x11", SDL_VIDEO_DRIVER="x11")
        env.pop("WAYLAND_DISPLAY", None)
        env["VK_DRIVER_FILES"] = os.environ["MOSAIC_LVP_ICD"]
        env[PIXELS] = pixels
        screen = f"-screen 0 1400x1000x24 -fbdir {pixels}"
        return subprocess.run(["xvfb-run", "-a", "-s", screen, sys.executable, *sys.argv], env=env).returncode


if __name__ == "__main__":
    if PIXELS not in os.environ:
        sys.exit(run_in_xvfb())
    parser = argparse.ArgumentParser()
    parser.add_argument("bins", nargs="?", default="build", type=Path)
    parser.add_argument("--shots", type=Path)
    options = parser.parse_args()
    if options.shots:
        options.shots.mkdir(parents=True, exist_ok=True)
    failures = 0
    for scenario in (slider_drag, counter_zoom, title_bars):
        try:
            scenario(options.bins, options.shots)
            print(f"ok {scenario.__name__}")
        except (AssertionError, RuntimeError, subprocess.TimeoutExpired) as e:
            failures += 1
            print(f"FAILED {scenario.__name__}: {e}")
    sys.exit(failures > 0)
