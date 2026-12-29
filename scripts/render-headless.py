"""Render a native Mosaic app and save the last successful frame as RGB PNG."""

import argparse
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import zlib


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def convert(ppm, output):
    # The native writer emits a fixed P6 header. Split only the header, since
    # the first pixel can itself contain whitespace or a newline.
    magic, size, maximum, rgb = ppm.read_bytes().split(b"\n", 3)
    w, h = map(int, size.split())
    if magic != b"P6" or maximum != b"255" or min(w, h) <= 0 or len(rgb) != 3 * w * h:
        raise ValueError("invalid Mosaic frame")
    rows = b"".join(b"\0" + rgb[i:i + 3 * w] for i in range(0, len(rgb), 3 * w))
    header = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
                       + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))
    print(f"{output} ({w}x{h})")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", help="Blood package name or path to an executable")
    parser.add_argument("output", type=Path)
    parser.add_argument("frames", type=int)
    parser.add_argument("args", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if not 1 <= args.frames <= 0xffffffff:
        parser.error("frames must be between 1 and 4294967295")
    env = dict(os.environ, MOSAIC_HEADLESS="1", MOSAIC_MAX_FRAMES=str(args.frames),
               DISPLAY="", WAYLAND_DISPLAY="")
    if sys.platform == "linux" and env.get("MOSAIC_HEADLESS_GPU") != "1":
        env["VK_DRIVER_FILES"] = env["MOSAIC_LVP_ICD"]
    with tempfile.TemporaryDirectory() as tmp:
        ppm = Path(tmp) / "frame.ppm"
        env["MOSAIC_DUMP_PPM"] = str(ppm)
        if "/" in args.app:
            command = [args.app]
        else:
            command = ["blood", "run", args.app + ".main", "--"]
        subprocess.run(command + args.args, env=env, check=True)
        if not ppm.exists():
            parser.error("app exited without presenting a frame")
        convert(ppm, args.output)


if __name__ == "__main__":
    main()
