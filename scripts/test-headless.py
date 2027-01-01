"""Check the headless runtime even when a Wayland display looks available."""

from contextlib import contextmanager
import os
from pathlib import Path
import runpy
import select
import socket
import subprocess
import sys
import tempfile


@contextmanager
def display_guard(tmp, env):
    if sys.platform == "darwin":
        yield
        return
    if sys.platform != "linux":
        raise SystemExit(f"unsupported headless host: {sys.platform}")
    with socket.socket(socket.AF_UNIX) as display:
        path = str(Path(tmp) / "wayland")
        display.bind(path)
        display.listen()
        env.update(WAYLAND_DISPLAY=path, DISPLAY="", SDL_VIDEO_DRIVER="invalid",
                   VK_DRIVER_FILES=os.environ["MOSAIC_LVP_ICD"])
        for key in ("WAYLAND_SOCKET", "NODEVICE_SELECT"):
            env.pop(key, None)
        try:
            yield
        finally:
            if select.select([display], [], [], 0)[0]:
                raise SystemExit("headless renderer connected to Wayland")


def main():
    read_ppm = runpy.run_path("scripts/assert-ppm.py")["read_ppm"]
    with tempfile.TemporaryDirectory() as tmp:
        app = Path(tmp) / "app.ppm"
        inspector = Path(tmp) / "inspector.ppm"
        env = dict(os.environ, MOSAIC_HEADLESS="1",
                   MOSAIC_HEADLESS_SCALE="1", MOSAIC_MAX_FRAMES="5", MOSAIC_INSPECT="1",
                   MOSAIC_HEADLESS_EVENTS="wait:3;resize:723,536",
                   MOSAIC_DUMP_PPM=str(app), MOSAIC_DUMP_INSPECTOR_PPM=str(inspector))
        env.pop("MOSAIC_HEADLESS_SIZE", None)
        with display_guard(tmp, env):
            subprocess.run(["build/mosaic_preview"], env=env, timeout=60, check=True)
        for frame, expected in ((app, (723, 536)), (inspector, (420, 720))):
            w, h, pixels = read_ppm(frame)
            if (w, h) != expected or pixels == pixels[:3] * (w * h):
                raise SystemExit(f"unexpected headless frame {frame.name} ({w}x{h})")
        print("Headless preview and Inspector passed on", sys.platform)


if __name__ == "__main__":
    main()
