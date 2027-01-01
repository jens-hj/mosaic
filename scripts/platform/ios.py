"""Run a Simulator build of examples/platform_probe on a new iPhone and check what reaches the screen.

usage: ios.py build/ios-sim/Payload/Mosaic.app OUTPUT_DIRECTORY
"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import plistlib
import re
import struct
import subprocess
import sys
import time
import zlib

from driver import Frame

DEVICE = "com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro"
SIMCTL = ["/usr/bin/xcrun", "simctl"]
START_SECONDS = 90
SELFTEST = "SELFTEST executed=6 failed=0"
# Colors from examples/platform_probe/main.blood.
BACKGROUND, TITLE, ACCENT = 0x101929, 0xe7eefb, 0x89b4fa
CORNERS = (0x40e9b0, 0x65afff, 0xff8c79, 0xffd469)


def rgb(color):
    return color >> 16, color >> 8 & 255, color & 255


def near(pixel, color, tolerance=6):
    return all(abs(a - b) <= tolerance for a, b in zip(pixel, rgb(color)))


def read_png(path):
    """Decode the 8-bit RGB or RGBA PNG that simctl writes."""
    data = Path(path).read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"{path} is not a PNG")
    at, packed = 8, b""
    while at < len(data):
        size, kind = struct.unpack(">I4s", data[at:at + 8])
        body = data[at + 8:at + 8 + size]
        if kind == b"IHDR":
            width, height, depth, color, _, _, interlace = struct.unpack(">IIBBBBB", body)
            if depth != 8 or color not in (2, 6) or interlace:
                raise ValueError(f"{path} has unsupported depth {depth}, color {color} or interlace {interlace}")
        elif kind == b"IDAT":
            packed += body
        at += size + 12
    n = 4 if color == 6 else 3
    stride, raw = width * n, zlib.decompress(packed)
    last, out = bytearray(stride), bytearray()
    for y in range(height):
        start = y * (stride + 1)
        filter_, row = raw[start], bytearray(raw[start + 1:start + 1 + stride])
        if filter_ == 2:
            row = bytearray((a + b) & 255 for a, b in zip(row, last))
        elif filter_:
            for i in range(stride):
                a = row[i - n] if i >= n else 0
                b = last[i]
                if filter_ == 1:
                    guess = a
                elif filter_ == 3:
                    guess = (a + b) // 2
                else:
                    c = last[i - n] if i >= n else 0
                    pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                    guess = a if pa <= pb and pa <= pc else b if pb <= pc else c
                row[i] = (row[i] + guess) & 255
        bgra = bytearray(b"\xff" * (4 * width))
        bgra[0::4], bgra[1::4], bgra[2::4] = row[2::n], row[1::n], row[0::n]
        out += bgra
        last = row
    return Frame(width, height, bytes(out))


def find_marker(frame, color, scale):
    """The 12-point safe-area marker. Require a solid square, so stray pixels cannot match."""
    side = round(12 * scale) - 2  # without its antialiased edge
    blue, green, red = color & 255, color >> 8 & 255, color >> 16
    for y in range(side // 2, frame.height, side // 2):
        row = frame.crop((0, y, frame.width, 1))
        for x in range(side // 2, frame.width, side // 2):
            b, g, r = row[4 * x:4 * x + 3]
            if abs(r - red) > 6 or abs(g - green) > 6 or abs(b - blue) > 6:
                continue
            left = top = 0
            while x - left > 0 and near(pixel(frame, x - left - 1, y), color):
                left += 1
            while y - top > 0 and near(pixel(frame, x, y - top - 1), color):
                top += 1
            box = (x - left, y - top, side, side)
            if (box[0] + side <= frame.width and box[1] + side <= frame.height
                    and sum(near(p, color) for p in frame.colors(box)) >= 0.98 * side * side):
                return box
    raise RuntimeError(f"no {side}px marker #{color:06x}. This is not the probe")


def pixel(frame, x, y):
    b, g, r = frame.crop((x, y, 1, 1))[:3]
    return r, g, b


def check_frame(frame, scale):
    """Require the probe's own content: markers, background, accent buttons and smooth text."""
    boxes = [find_marker(frame, color, scale) for color in CORNERS]
    (left, top), (right, top2), (left2, bottom), (right2, bottom2) = (box[:2] for box in boxes)
    if max(abs(left - left2), abs(right - right2), abs(top - top2), abs(bottom - bottom2)) > 1:
        raise RuntimeError(f"safe-area markers are not a rectangle: {boxes}")
    if right - left < 0.8 * frame.width or bottom - top < 0.7 * frame.height:
        raise RuntimeError(f"safe-area markers cover too little of the screen: {boxes}")
    side = boxes[0][2]
    body = list(frame.colors((left, top, right + side - left, bottom + side - top)))
    dark = sum(near(p, BACKGROUND) for p in body) / len(body)
    accent = sum(near(p, ACCENT) for p in body) / scale**2
    if not 0.3 < dark < 0.95:
        raise RuntimeError(f"{dark:.0%} of the safe area is background")
    if accent < 2000:
        raise RuntimeError(f"only {accent:.0f} square points of accent color")

    # Title text blends one ink over one background. Count the solid ink and the
    # partly covered pixels on that blend, which a 1-bit or empty glyph lacks.
    title = (left + round(20 * scale), top + round(16 * scale), round(180 * scale), round(38 * scale))
    low, high = rgb(BACKGROUND), rgb(TITLE)
    solid = smooth = other = 0
    for p in frame.colors(title):
        cover = [(c - a) / (b - a) for c, a, b in zip(p, low, high)]
        mean = sum(cover) / 3
        if max(cover) - min(cover) > 0.12:
            other += 1
        elif mean > 0.95:
            solid += 1
        elif mean > 0.05:
            smooth += 1
    if solid < 150 * scale or smooth < 100 * scale or other > smooth // 20:
        raise RuntimeError(f"title has {solid} solid, {smooth} partly covered and {other} foreign pixels")
    return (f"{frame.width}x{frame.height}, markers at {left},{top} to {right + side},{bottom + side}, "
            f"{dark:.0%} background, {accent:.0f}pt² accent, title {solid} solid + {smooth} antialiased px")


def simctl(*args, **kwargs):
    return subprocess.run([*SIMCTL, *map(str, args)], check=True, text=True, **kwargs)


def query(*args):
    return json.loads(simctl("list", *args, "--json", stdout=subprocess.PIPE).stdout)


@contextmanager
def new_device():
    """Create, boot and always delete a device of our own. Never touch the user's devices."""
    runtimes = [r for r in query("runtimes", "available")["runtimes"] if ".iOS-" in r["identifier"]]
    if not runtimes:
        sys.exit("No iOS Simulator runtime is installed")
    runtime = max(runtimes, key=lambda r: tuple(map(int, r["version"].split("."))))
    udid = simctl("create", f"mosaic-{os.getpid()}", DEVICE, runtime["identifier"],
                  stdout=subprocess.PIPE).stdout.strip()
    print(f"Created iPhone 16 Pro {udid} on iOS {runtime['version']} ({runtime['buildversion']})", flush=True)
    try:
        simctl("bootstatus", udid, "-b", stdout=subprocess.DEVNULL, timeout=420)
        yield udid
    finally:
        subprocess.run([*SIMCTL, "shutdown", udid])
        simctl("delete", udid)
        if udid in json.dumps(query("devices")):
            raise RuntimeError(f"Simulator {udid} still exists")
        print(f"Deleted Simulator {udid}", flush=True)


def crash_reports(name):
    logs = Path.home() / "Library/Logs/DiagnosticReports"
    return {p for p in logs.rglob(f"{name}*") if p.suffix in (".ips", ".crash")}


def app_pid(udid, bundle_id):
    jobs = simctl("spawn", udid, "launchctl", "list", stdout=subprocess.PIPE).stdout
    found = re.search(rf"^(\d+)\s+\S+\s+UIKitApplication:{re.escape(bundle_id)}\b", jobs, re.M)
    return int(found[1]) if found else None


def observe(udid, bundle_id, console, log, out):
    def capture(name):
        path = out / name
        simctl("io", udid, "screenshot", "--type=png", path, stderr=subprocess.DEVNULL)
        return read_png(path)

    def alive():
        if console.poll() is not None:
            raise RuntimeError(f"the app exited with {console.returncode}")

    deadline = time.monotonic() + START_SECONDS
    while SELFTEST not in log.read_text(errors="replace"):
        alive()
        if time.monotonic() > deadline:
            raise RuntimeError(f"no '{SELFTEST}' in the console")
        time.sleep(0.5)
    pid = app_pid(udid, bundle_id)
    while True:
        alive()
        try:
            first, summary = (frame := capture("probe.png")), check_frame(frame, 3)
            break
        except RuntimeError as error:
            if time.monotonic() > deadline:
                raise
            print(f"Waiting for the first frame: {error}", flush=True)
            time.sleep(1)
    print(f"Frame passed: {summary}")
    time.sleep(1)
    second = capture("probe-later.png")
    check_frame(second, 3)
    # The glass moves on every frame. Skip the top, where iOS draws its clock.
    body = (0, first.height // 5, first.width, first.height // 2)
    if first.crop(body) == second.crop(body):
        raise RuntimeError("the app stopped rendering after its first frame")
    alive()
    if pid is None or app_pid(udid, bundle_id) != pid:
        raise RuntimeError(f"the app did not stay alive as pid {pid}")
    print(f"Still animating as pid {pid}")


def main(bundle, out):
    out.mkdir(parents=True, exist_ok=True)
    info = plistlib.loads((bundle / "Info.plist").read_bytes())
    bundle_id, name = info["CFBundleIdentifier"], info["CFBundleExecutable"]
    # A Nix shell names its own SDK. Use the Xcode selected on this Mac instead.
    for key in ("DEVELOPER_DIR", "SDKROOT"):
        os.environ.pop(key, None)
    before = crash_reports(name)
    with new_device() as udid:
        simctl("install", udid, bundle)
        log = out / "console.log"
        with log.open("wb") as sink:
            console = subprocess.Popen([*SIMCTL, "launch", "--console-pty", udid, bundle_id], stdin=subprocess.DEVNULL,
                                       stdout=sink, stderr=subprocess.STDOUT,
                                       env=dict(os.environ, SIMCTL_CHILD_MOSAIC_WGPU_LOG="1"))
        try:
            observe(udid, bundle_id, console, log, out)
            simctl("terminate", udid, bundle_id)
            console.wait(timeout=20)
        finally:
            if console.poll() is None:
                console.kill()
            text = log.read_text(errors="replace")
            print(text[:8000], flush=True)
    # ReportCrash writes asynchronously.
    time.sleep(5)
    if new := crash_reports(name) - before:
        raise RuntimeError(f"new crash reports: {sorted(map(str, new))}")
    if "uncaptured error" in text or "panicked" in text:
        raise RuntimeError("wgpu reported an error")
    print("No new crash reports. iOS Simulator probe passed")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    try:
        main(Path(sys.argv[1]), Path(sys.argv[2]))
    except (RuntimeError, ValueError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"iOS Simulator probe failed: {error}")
