"""Check the headless runtime even when a Wayland display looks available."""

import os
from pathlib import Path
import runpy
import select
import socket
import subprocess
import sys
import tempfile


def main():
    read_ppm = runpy.run_path("scripts/assert-ppm.py")["read_ppm"]
    with tempfile.TemporaryDirectory() as tmp, socket.socket(socket.AF_UNIX) as display:
        path = str(Path(tmp) / "wayland")
        display.bind(path)
        display.listen()
        app = Path(tmp) / "app.ppm"
        inspector = Path(tmp) / "inspector.ppm"
        env = dict(os.environ, WAYLAND_DISPLAY=path, DISPLAY="", SDL_VIDEO_DRIVER="invalid",
                   VK_DRIVER_FILES=os.environ["MOSAIC_LVP_ICD"], MOSAIC_HEADLESS="1",
                   MOSAIC_HEADLESS_SCALE="1", MOSAIC_MAX_FRAMES="5", MOSAIC_INSPECT="1",
                   MOSAIC_HEADLESS_EVENTS="wait:3;resize:723,536",
                   MOSAIC_DUMP_PPM=str(app), MOSAIC_DUMP_INSPECTOR_PPM=str(inspector))
        for key in ("WAYLAND_SOCKET", "NODEVICE_SELECT", "MOSAIC_HEADLESS_SIZE"):
            env.pop(key, None)
        # A client that attempts a Wayland roundtrip will block here until timeout.
        try:
            subprocess.run(["build/mosaic_preview"], env=env, timeout=60, check=True)
        finally:
            if select.select([display], [], [], 0)[0]:
                raise SystemExit("headless renderer connected to Wayland")
        for frame, expected in ((app, (723, 536)), (inspector, (420, 720))):
            w, h, pixels = read_ppm(frame)
            if (w, h) != expected or pixels == pixels[:3] * (w * h):
                raise SystemExit(f"unexpected headless frame {frame.name} ({w}x{h})")
        print("Headless preview and Inspector passed with no display connection")


if __name__ == "__main__" and sys.platform == "linux":
    main()
