"""Check the headless runtime even when a Wayland display looks available."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import os
from pathlib import Path
import runpy
import select
import shutil
import socket
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).with_name("platform")))
from driver import Frame  # noqa: E402
from ios import check_frame  # noqa: E402

EXE = ".exe" if sys.platform == "win32" else ""
WARP = "adapter=Microsoft Basic Render Driver"


@contextmanager
def display_guard(tmp, env):
    if sys.platform == "darwin":
        yield
        return
    if sys.platform == "win32":
        # A driver that does not exist fails any attempt to open SDL's video subsystem.
        env.update(SDL_VIDEO_DRIVER="invalid", MOSAIC_WGPU_LOG="1")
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


def run_app(name, env, directory="build", timeout=60):
    """Windows has no list of drivers to restrict, so look at the adapter that the app reports there."""
    log = subprocess.PIPE if sys.platform == "win32" else None
    result = subprocess.run([f"{directory}/{name}{EXE}"], env=env, timeout=timeout, stderr=log, text=True)
    if result.returncode or (log and WARP not in result.stderr):
        raise SystemExit(f"{name} exited with {result.returncode}: {result.stderr}")


def check_fxc(tmp, env, read_ppm):
    """Without DXC, wgpu-native falls back to the compiler that is part of Windows. It rejects more shaders."""
    alone = Path(tmp) / "fxc"
    alone.mkdir()
    for lib in ("SDL3", "wgpu_native", "accesskit", "fribidi"):
        shutil.copy(Path(os.environ["SDL3_DIR"]) / f"bin/{lib}.dll", alone)
    system = Path(os.environ["SystemRoot"])

    def draw(name, compiler):
        directory, path, timeout = "build", os.environ["PATH"], 60
        if compiler == "fxc":
            # FXC takes over a minute for the shaders of one app on a CI runner.
            directory, path, timeout = alone, f"{system / 'System32'};{system}", 300
            shutil.copy(f"build/{name}.exe", alone)
        frame = Path(tmp) / f"{name}-{compiler}.ppm"
        run_app(name, dict(env, PATH=path, MOSAIC_INSPECT="0", MOSAIC_MAX_FRAMES="2", MOSAIC_HEADLESS_EVENTS="",
                           MOSAIC_DUMP_PPM=str(frame)), directory, timeout)
        return read_ppm(frame)

    names = "glass_mosaic", "components_demo"
    with ThreadPoolExecutor() as pool:
        frames = {(name, compiler): pool.submit(draw, name, compiler) for name in names for compiler in ("dxc", "fxc")}
    for name in names:
        width, height, dxc = frames[name, "dxc"].result()
        *size, fxc = frames[name, "fxc"].result()
        if size != [width, height] or dxc == dxc[:3] * (width * height):
            raise SystemExit(f"{name}: unexpected frame {width}x{height} with DXC, {size} with FXC")
        # Animations advance with real time, so compare the frames as a whole.
        different = sum(abs(a - b) > 24 for a, b in zip(dxc, fxc)) / len(dxc)
        if different > 0.05:
            raise SystemExit(f"{name}: FXC changes {different:.1%} of the frame")
        print(f"{name} with FXC differs from DXC in {different:.2%} of the frame")


def check_probe(tmp, env, read_ppm):
    probe = Path(tmp) / "probe.ppm"
    env = dict(env, MOSAIC_INSPECT="0", MOSAIC_DUMP_PPM=str(probe), MOSAIC_HEADLESS_SCALE="1.5",
               MOSAIC_HEADLESS_SIZE="400x600", MOSAIC_HEADLESS_EVENTS="down:50,80;up:50,80")
    env.pop("MOSAIC_DUMP_INSPECTOR_PPM", None)
    run_app("platform_probe", env)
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
    result = subprocess.run([f"build/platform_probe{EXE}", "--selftest"], env=env,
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
            run_app("mosaic_preview", env)
            check_probe(tmp, env, read_ppm)
            if sys.platform == "win32":
                check_fxc(tmp, env, read_ppm)
        for frame, expected in ((app, (723, 536)), (inspector, (420, 720))):
            w, h, pixels = read_ppm(frame)
            if (w, h) != expected or pixels == pixels[:3] * (w * h):
                raise SystemExit(f"unexpected headless frame {frame.name} ({w}x{h})")
        print("Headless preview and Inspector passed on", sys.platform)


if __name__ == "__main__":
    main()
