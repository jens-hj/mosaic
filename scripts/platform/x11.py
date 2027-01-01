"""Linux driver. Every test runs on a private Xvfb screen, AT-SPI also gets a private bus."""

import ast
import ctypes
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time

from driver import Accessibility, Driver, Frame, TIMEOUT_SECONDS

PIXELS = "MOSAIC_SMOKE_PIXELS"


class X11(Driver):
    def start(self, binary, args, env):
        self.origin = None
        self.framebuffer = Path(os.environ[PIXELS]) / "Xvfb_screen0"
        self.process = subprocess.Popen([binary, *args], env=env)

    def find_window(self, title):
        self.window = self.xdotool("search", "--all", "--sync", "--onlyvisible", "--limit", "1",
                                   "--pid", str(self.process.pid), "--name", title)
        self.xdotool("windowmove", self.window, "0", "0")
        self.xdotool("windowfocus", "--sync", self.window)

    def wait(self, seconds):
        return self.process.wait(timeout=seconds)

    def close(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.wait(5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.wait(5)

    def xdotool(self, *args):
        run = subprocess.run(["xdotool", *args], capture_output=True, text=True, timeout=TIMEOUT_SECONDS)
        if run.returncode != 0:
            raise RuntimeError(f"xdotool {' '.join(args)}: {run.stderr.strip()}")
        return run.stdout.strip()

    def key(self, key):
        self.xdotool("key", key)

    def move(self, x, y):
        self.xdotool("mousemove", "--window", self.window, str(x), str(y))

    def button(self, down):
        self.xdotool("mousedown" if down else "mouseup", "1")

    def type(self, text):
        self.xdotool("type", "--", text)

    def resize(self, width, height):
        self.origin = None
        self.xdotool("windowsize", "--sync", self.window, str(width), str(height))

    def screenshot(self):
        if self.process.poll() is not None:
            raise RuntimeError(f"app exited with {self.process.returncode}")
        geometry = self.xdotool("getwindowgeometry", "--shell", self.window)
        g = dict(line.split("=") for line in geometry.splitlines())
        x, y, w, h = (int(g[key]) for key in ("X", "Y", "WIDTH", "HEIGHT"))
        data = self.framebuffer.read_bytes()
        head = struct.unpack_from(">25I", data)
        if head[1] != 7 or head[11] != 32 or head[7] != 0:
            raise ValueError("expected little-endian 32-bit XWD v7")
        if x < 0 or y < 0 or x + w > head[4] or y + h > head[5]:
            raise ValueError(f"window outside Xvfb screen: {g}")
        start = head[0] + 12 * head[19] + 4 * x
        stride = head[12]
        self.origin, self.stride = start + y * stride, stride
        pixels = b"".join(data[start + r * stride : start + r * stride + 4 * w] for r in range(y, y + h))
        return Frame(w, h, pixels)

    def pixel(self, x, y):
        # The idle preview stays at the position of its last screenshot.
        # Avoid launching xdotool or copying multiple MB for each 20 ms poll.
        if self.process.poll() is not None:
            raise RuntimeError(f"app exited with {self.process.returncode}")
        if self.origin is None:
            self.screenshot()
        with self.framebuffer.open("rb") as screen:
            screen.seek(self.origin + y * self.stride + x * 4)
            return screen.read(3)[::-1]

    def move_requests(self):
        return MoveRequests()

    def accessibility(self):
        return AtSpi(self.process)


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


def run_in_xvfb():
    """Runs this script again on an X server of its own."""
    with tempfile.TemporaryDirectory() as pixels:
        env = dict(os.environ, SDL_VIDEODRIVER="x11", SDL_VIDEO_DRIVER="x11")
        env.pop("WAYLAND_DISPLAY", None)
        env["VK_DRIVER_FILES"] = os.environ["MOSAIC_LVP_ICD"]
        env[PIXELS] = pixels
        # Xvfb resets when its last client leaves, and refuses an app that starts meanwhile.
        screen = f"-screen 0 1400x1000x24 -noreset -fbdir {pixels}"
        return subprocess.run(["xvfb-run", "-a", "-s", screen, sys.executable, *sys.argv], env=env).returncode


def output(*args):
    return subprocess.check_output(args, text=True, timeout=5).strip()


def bus(address, node, method, *args):
    return output("gdbus", "call", *address, "--dest", node[0], "--object-path",
                  node[1], "--method", method, *args)


class AtSpi(Accessibility):
    def __init__(self, app):
        if os.environ.get("MOSAIC_PRIVATE_ATSPI") != "1":
            raise RuntimeError("AT-SPI requires an isolated test bus")
        self.app = app
        self.session = ["--session"]
        self.launcher = ("org.a11y.Bus", "/org/a11y/bus")
        address, = ast.literal_eval(bus(self.session, self.launcher, "org.a11y.Bus.GetAddress"))
        self.atspi = ["--address", address]
        self.registry = ("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root")
        self.accessible = "org.a11y.atspi.Accessible"
        self.props = "org.freedesktop.DBus.Properties"
        self.enable(True)

    def snapshot(self):
        pending = [self.registry]
        names = {}
        while pending:
            node = pending.pop()
            name = bus(self.atspi, node, self.props + ".Get", self.accessible, "Name")
            # gdbus prints a one-element tuple containing a string variant.
            if not name.startswith("(<") or not name.endswith(">,)"):
                raise ValueError(f"unexpected accessible name: {name}")
            names[ast.literal_eval(name[2:-3])] = node
            children = bus(self.atspi, node, self.accessible + ".GetChildren")
            if "[]" not in children:
                pending.extend(ast.literal_eval(children.replace("objectpath ", ""))[0])
        return names

    def names(self):
        return self.snapshot().keys()

    def wait_for(self, name):
        end = time.monotonic() + 10
        while time.monotonic() < end:
            assert self.app.poll() is None, f"application exited with {self.app.returncode}"
            names = self.snapshot()
            if key := names.get(name):
                return key
            time.sleep(0.1)
        raise AssertionError(f"missing {name!r} in AT-SPI tree {names}")

    def assert_button(self, button):
        role = bus(self.atspi, button, self.accessible + ".GetRole")
        assert role == "(uint32 43,)", role
        bounds, = ast.literal_eval(bus(self.atspi, button, "org.a11y.atspi.Component.GetExtents", "1"))
        assert bounds[2] > 0 and bounds[3] > 0, bounds
        return bounds

    def activate(self, button):
        result = bus(self.atspi, button, "org.a11y.atspi.Action.DoAction", "0")
        assert result == "(true,)", result

    def enable(self, enabled):
        bus(self.session, self.launcher, self.props + ".Set", "org.a11y.Status", "IsEnabled",
            "<true>" if enabled else "<false>")

    def reconnect(self):
        self.enable(False)
        end = time.monotonic() + 5
        while "[]" not in bus(self.atspi, self.registry, self.accessible + ".GetChildren"):
            if time.monotonic() > end:
                raise AssertionError("counter remained registered during deactivation")
            time.sleep(0.1)
        self.enable(True)


def isolated_accessibility():
    # Never change the desktop user's accessibility settings.
    with tempfile.TemporaryDirectory() as runtime:
        # Only activate the pinned accessibility services. System portal
        # services can otherwise mount a document store in our runtime dir.
        prefix = output("pkg-config", "--variable=prefix", "atspi-2")
        config = Path(runtime) / "session.conf"
        config.write_text(f"""<busconfig>
            <type>session</type><listen>unix:tmpdir=/tmp</listen><auth>EXTERNAL</auth>
            <servicedir>{prefix}/share/dbus-1/services</servicedir>
            <policy context="default">
                <allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/>
            </policy>
        </busconfig>""")
        os.environ.update(XDG_RUNTIME_DIR=runtime, SDL_VIDEO_DRIVER="x11",
                          ATSPI_DBUS_IMPLEMENTATION="dbus-daemon", GSETTINGS_BACKEND="memory",
                          VK_DRIVER_FILES=os.environ["MOSAIC_LVP_ICD"])
        os.environ.pop("AT_SPI_BUS_ADDRESS", None)
        # Let the launcher load the private libdbus matching its dbus-daemon.
        os.environ["MOSAIC_TEST_LIBS"] = os.environ.pop("LD_LIBRARY_PATH", "")
        os.environ["MOSAIC_PRIVATE_ATSPI"] = "1"
        subprocess.run(["dbus-run-session", f"--config-file={config}", "--",
                        sys.executable, *sys.argv], check=True, timeout=45)
