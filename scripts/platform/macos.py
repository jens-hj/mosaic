"""Cocoa windows on the 1x macOS CI desktop. Requires Accessibility and Screen Recording."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

from driver import Accessibility, Driver, Frame, TIMEOUT_SECONDS


class MacOS(Driver):
    def start(self, binary, args, env):
        self.helper = binary.parent / "macos-driver"
        self.down = False
        self.process = subprocess.Popen([binary, *args], env=env)

    def call(self, operation, *args):
        if self.process.poll() is not None:
            raise RuntimeError(f"app exited with {self.process.returncode}")
        return subprocess.check_output([self.helper, str(self.process.pid), operation, *map(str, args)],
                                       timeout=TIMEOUT_SECONDS)

    def find_window(self, title):
        self.title = title
        deadline = time.monotonic() + TIMEOUT_SECONDS
        while not (info := json.loads(self.call("window", title))):
            if time.monotonic() > deadline:
                raise RuntimeError(f"no window named {title!r}")
            time.sleep(0.1)
        self.window = info["id"]
        self.bar = info["titleHeight"]
        self.origin = info["x"], info["y"] + self.bar
        time.sleep(0.2)  # AXFrontmost takes effect asynchronously.
        # The default preview is wider than the runner desktop.
        if title == "Live .mosaic Preview":
            self.call("resize", 800, 600 + self.bar)
            time.sleep(0.2)
            bounds = json.loads(self.call("window", title))
            self.origin = bounds["x"], bounds["y"] + self.bar

    def screenshot(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "window.png"
            subprocess.run(["/usr/sbin/screencapture", "-x", "-o", f"-l{self.window}", path],
                           check=True, timeout=TIMEOUT_SECONDS)
            size, pixels = self.call("pixels", path).split(b"\n", 1)
        width, height = map(int, size.split())
        return Frame(width, height - self.bar, pixels[self.bar * width * 4:])

    def move(self, x, y):
        self.point = self.origin[0] + x, self.origin[1] + y
        self.call("mouse", "drag" if self.down else "move", *self.point)

    def button(self, down):
        self.call("mouse", "down" if down else "up", *self.point)
        self.down = down

    # Virtual key codes on the runner's US keyboard.
    codes = {
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "equal": 24, "0": 29,
        "o": 31, "u": 32, "i": 34, "p": 35, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46, "Escape": 53,
    }

    def key(self, key):
        modifier, _, name = key.rpartition("+")
        self.call("keys", ("ctrl+" if modifier == "ctrl" else "") + str(self.codes[name]))

    def type(self, text):
        self.call("keys", *(self.codes[c] for c in text))

    def resize(self, width, height):
        self.call("resize", width, height + self.bar)
        self.find_window(self.title)

    def open_url(self):
        tree = self.accessibility()
        button = tree.wait_for("Open link")
        tree.assert_button(button)
        assert not json.loads(self.call("browser"))["active"]
        tree.activate(button)
        deadline = time.monotonic() + TIMEOUT_SECONDS
        while not json.loads(self.call("browser"))["active"]:
            if time.monotonic() > deadline:
                raise RuntimeError("open_url did not activate the default HTTPS handler")
            time.sleep(0.1)

    def accessibility(self):
        return AX(self)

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


class AX(Accessibility):
    def __init__(self, app):
        self.app = app

    def snapshot(self):
        return {node["name"]: node for node in json.loads(self.app.call("tree"))}

    def names(self):
        return self.snapshot().keys()

    def wait_for(self, name):
        deadline = time.monotonic() + TIMEOUT_SECONDS
        while name not in (nodes := self.snapshot()):
            if time.monotonic() > deadline:
                raise AssertionError(f"missing {name!r} in {list(nodes)}")
            time.sleep(0.1)
        return nodes[name]

    def assert_button(self, node):
        x, y, w, h = node["bounds"]
        assert node["role"] == "AXButton" and w > 0 and h > 0, node
        return x, y, w, h

    def activate(self, node):
        self.app.call("press", node["name"])

    def reconnect(self):
        # Each helper process creates its own AXUIElement application.
        self.snapshot()


def pasteboard(text):
    copied = subprocess.check_output(["/usr/bin/pbpaste"], timeout=5)
    assert copied == text.encode(), "OS pasteboard did not contain the typed selection"
    subprocess.run(["/usr/bin/pbcopy"], input=text.encode(), check=True, timeout=5)


def metal_examples(bins, work):
    for source in sorted(Path("examples").glob("*/main.blood")):
        name = source.parent.name
        env = dict(os.environ, MOSAIC_WGPU_LOG="1")
        if name == "counter_mosaic":
            env["MOSAIC_DUMP_PPM"] = str(work / "counter.ppm")
        result = subprocess.run([bins / name, "--frames", "5"], timeout=60, env=env,
                                stderr=subprocess.PIPE, text=True)
        if result.returncode or "backend=5" not in result.stderr or "error" in result.stderr.lower():
            raise RuntimeError(f"{name} exited with {result.returncode}: {result.stderr}")
        print(f"ok {name}, 5 frames on Metal", result.stderr.strip(), flush=True)
    subprocess.run(["python3", "scripts/assert-ppm.py", work / "counter.ppm"], check=True)
