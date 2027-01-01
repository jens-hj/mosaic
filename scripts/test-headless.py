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

sys.path.insert(0, str(Path(__file__).with_name("platform")))
from driver import Frame  # noqa: E402
from ios import check_frame  # noqa: E402


@contextmanager
def display_guard(tmp, env):
    if sys.platform in ("darwin", "win32"):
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


def check_probe(tmp, env, read_ppm):
    probe = Path(tmp) / "probe.ppm"
    env = dict(env, MOSAIC_INSPECT="0", MOSAIC_DUMP_PPM=str(probe), MOSAIC_HEADLESS_SCALE="1.5",
               MOSAIC_HEADLESS_SIZE="400x600", MOSAIC_HEADLESS_EVENTS="down:50,80;up:50,80")
    env.pop("MOSAIC_DUMP_INSPECTOR_PPM", None)
    subprocess.run(["build/platform_probe"], env=env, timeout=60, check=True)
    w, h, pixels = read_ppm(probe)
    if (w, h) != (600, 900):
        raise SystemExit(f"unexpected 1.5× probe size {w}x{h}")
    for x, y, color in [(8, 8, "40e9b0"), (w-8, 8, "65afff"),
                        (8, h-8, "ff8c79"), (w-8, h-8, "ffd469")]:
        i = 3 * (y*w+x)
        if any(abs(a-b) > 4 for a, b in zip(pixels[i:i+3], bytes.fromhex(color))):
            raise SystemExit(f"missing safe-area marker at {x},{y}")
    # Keep the iOS Simulator's content check honest on a machine without one.
    bgra = bytearray(b"\xff" * (4 * w * h))
    bgra[0::4], bgra[1::4], bgra[2::4] = pixels[2::3], pixels[1::3], pixels[0::3]
    print("Probe frame:", check_frame(Frame(w, h, bytes(bgra)), 1.5))
    # Renderer-only checks create no SDL window. Disable implicit display
    # selection here, after the preview has exercised the startup guard.
    if sys.platform == "linux":
        env["NODEVICE_SELECT"] = "1"
    result = subprocess.run(["build/platform_probe", "--selftest"], env=env,
                            timeout=60, check=True, stdout=subprocess.PIPE, text=True)
    if result.stdout.splitlines() != ["SELFTEST executed=6 failed=0"]:
        raise SystemExit(f"unexpected probe self-test summary {result.stdout!r}")
    print(result.stdout.strip())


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
            check_probe(tmp, env, read_ppm)
        for frame, expected in ((app, (723, 536)), (inspector, (420, 720))):
            w, h, pixels = read_ppm(frame)
            if (w, h) != expected or pixels == pixels[:3] * (w * h):
                raise SystemExit(f"unexpected headless frame {frame.name} ({w}x{h})")
        print("Headless preview and Inspector passed on", sys.platform)


if __name__ == "__main__":
    main()
