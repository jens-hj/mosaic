"""Check the counter frame written by the native MOSAIC_DUMP_PPM hook."""

import sys
from pathlib import Path


def read_ppm(path):
    magic, size, maximum, rgb = Path(path).read_bytes().split(b"\n", 3)
    if magic != b"P6" or maximum != b"255":
        raise ValueError(f"{path} must be a binary RGB8 PPM")
    width, height = map(int, size.split())
    if width <= 0 or height <= 0 or len(rgb) != 3 * width * height:
        raise ValueError(f"{path} has invalid dimensions or truncated pixels")
    return width, height, rgb


if __name__ == "__main__":
    width, height, rgb = read_ppm(sys.argv[1])
    # Look for the Mocha blue counter or button against the dark background.
    blue = sum(b > 200 and b > r + 60 for r, b in zip(rgb[0::3], rgb[2::3]))
    dark = sum(b < 100 for b in rgb[2::3])
    if blue < 100 or dark < width * height // 2:
        raise SystemExit(f"Unexpected counter frame with {blue} blue and {dark} dark pixels")
    print(f"Counter frame passed ({width}x{height}, {blue} accent pixels)")
