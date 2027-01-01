"""Wayland driver on a private headless Sway session, drawn by pixman without a GPU.

The seat has no pointer, so the pointer operations stay unimplemented.
"""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

from driver import Driver, Frame, TIMEOUT_SECONDS

CONFIG = """xwayland disable
output HEADLESS-1 mode 1400x1000
default_border none
for_window [title=".*"] floating enable
"""


def until(what, condition):
    deadline = time.monotonic() + TIMEOUT_SECONDS
    while not (value := condition()):
        if time.monotonic() > deadline:
            raise RuntimeError(f"no {what} within {TIMEOUT_SECONDS} s")
        time.sleep(0.05)
    return value


def output(*args):
    run = subprocess.run(args, capture_output=True, timeout=TIMEOUT_SECONDS)
    if run.returncode != 0:
        raise RuntimeError(f"{' '.join(args)}: {(run.stderr or run.stdout).decode().strip()}")
    return run.stdout


def sway(*args):
    return json.loads(output("swaymsg", "--raw", *args))


def windows(node):
    if node.get("pid"):
        yield node
    for child in node["nodes"] + node["floating_nodes"]:
        yield from windows(child)


@contextmanager
def session():
    """Points this process and its children at a compositor of their own."""
    with tempfile.TemporaryDirectory() as runtime:
        for name in ("DISPLAY", "WAYLAND_DISPLAY"):
            os.environ.pop(name, None)
        socket = Path(runtime) / "sway.sock"
        os.environ.update(XDG_RUNTIME_DIR=runtime, SWAYSOCK=str(socket), SDL_VIDEODRIVER="wayland",
                          SDL_VIDEO_DRIVER="wayland", VK_DRIVER_FILES=os.environ["MOSAIC_LVP_ICD"])
        config, log = Path(runtime) / "config", Path(runtime) / "sway.log"
        config.write_text(CONFIG)
        env = dict(os.environ, WLR_BACKENDS="headless", WLR_LIBINPUT_NO_DEVICES="1", WLR_RENDERER="pixman")
        # Sway comes with its own libraries.
        env.pop("LD_LIBRARY_PATH", None)
        with log.open("wb") as out:
            compositor = subprocess.Popen(["sway", "-c", config], env=env, stdout=out, stderr=out)
        keyboard = None
        try:
            def display():
                if compositor.poll() is not None:
                    raise RuntimeError(f"sway exited with {compositor.returncode}")
                return socket.exists() and next(Path(runtime).glob("wayland-?"), None)

            os.environ["WAYLAND_DISPLAY"] = until("Wayland socket", display).name
            # Each wtype brings a keyboard and takes it away again. Hold one for the whole session,
            # so that an app has bound the keyboard of the seat before the first key.
            keyboard = subprocess.Popen(["wtype", "-s", "1800000", "-k", "Shift_L"])
            until("keyboard on the seat", lambda: any(s["capabilities"] & 2 for s in sway("-t", "get_seats")))
            yield
            if compositor.poll() is not None:
                raise RuntimeError(f"sway exited with {compositor.returncode}")
        except BaseException:
            print(log.read_text(errors="replace")[-4000:])
            raise
        finally:
            for process in (keyboard, compositor):
                if process:
                    process.terminate()
                    process.wait(10)


class Wayland(Driver):
    def start(self, binary, args, env):
        self.process = subprocess.Popen([binary, *args], env=env)

    def node(self):
        if self.process.poll() is not None:
            raise RuntimeError(f"app exited with {self.process.returncode}")
        return next((n for n in windows(sway("-t", "get_tree")) if n["pid"] == self.process.pid), None)

    def find_window(self, title):
        def focused():
            node = self.node()
            return node and node["focused"] and re.search(title, node["name"] or "") and node

        node = until(f"focused window {title!r}", focused)
        if node["shell"] != "xdg_shell":
            raise RuntimeError(f"not a native Wayland window: {node['shell']}")

    def key(self, key):
        *modifiers, key = key.split("+")
        args = [arg for name in modifiers for arg in ("-M", name)]
        output("wtype", *args, "-k", key)

    def resize(self, width, height):
        for reply in sway(f"[pid={self.process.pid}] resize set {width} px {height} px"):
            if not reply["success"]:
                raise RuntimeError(f"resize: {reply}")

    def screenshot(self):
        r = self.node()["rect"]
        data = output("grim", "-t", "ppm", "-g", f"{r['x']},{r['y']} {r['width']}x{r['height']}", "-")
        _, size, _, rgb = data.split(b"\n", 3)
        width, height = map(int, size.split())
        pixels = bytearray(b"\xff" * (4 * width * height))
        pixels[0::4], pixels[1::4], pixels[2::4] = rgb[2::3], rgb[1::3], rgb[0::3]
        return Frame(width, height, bytes(pixels))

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
