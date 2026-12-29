"""Xvfb regressions. Run python3 tools/mosaic_preview/smoke.py build/mosaic_preview in nix develop."""

import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time


def wait_for(predicate, seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.02)
    return False


def check_window(binary, work):
    # Xvfb writes the actual displayed framebuffer to a memory-mapped XWD.
    # No extra input events or forced renders while measuring idle reloads.
    framebuffer = work / "Xvfb_screen0"
    source = work / "preview.mosaic"
    black = 'col bg: #000000 { text "TEST LABEL" font_size: 38 color: #ffffff }'
    source.write_text(black)
    failures = []

    def check(name, passed):
        print(name, "PASS" if passed else "FAIL", flush=True)
        if not passed:
            failures.append(name)

    process = subprocess.Popen([binary, source])
    try:
        window = subprocess.check_output(
            ["xdotool", "search", "--sync", "--onlyvisible", "--limit", "1", "--name", "Live .mosaic Preview"],
            timeout=15, text=True,
        ).strip()
        geom = subprocess.check_output(["xdotool", "getwindowgeometry", "--shell", window], text=True)
        g = dict(line.split("=") for line in geom.splitlines())
        x, y = int(g["X"]), int(g["Y"])
        data = framebuffer.read_bytes()
        header = struct.unpack_from(">25I", data)
        assert header[1] == 7 and header[11] == 32 and header[7] == 0
        row = header[12]
        start = header[0] + header[19] * 12 + y * row + x * 4
        center = start + (int(g["HEIGHT"]) // 2) * row + (int(g["WIDTH"]) // 3) * 4

        def color():
            assert process.poll() is None
            with framebuffer.open("rb") as f:
                f.seek(center)
                return f.read(3)[::-1]

        def error_banner():
            data = framebuffer.read_bytes()
            bar = start + (int(g["HEIGHT"]) - 44) * row
            # The danger color in both palettes has more red than green.
            return sum(data[p+2] > data[p+1] + 40 and data[p] > 70
                       for line in range(bar + 6*row, bar + 38*row, row)
                       for p in range(line+16*4, line + 300*4, 4)) > 60

        def white_text():
            data = framebuffer.read_bytes()
            return sum(data[p:p+1200].count(b"\xff\xff\xff") for p in range(start, start+80*row, row)) > 100

        check("R-WIN-03 white label in content", wait_for(white_text, 5))
        assert color() == b"\x00\x00\x00", color()
        time.sleep(0.5)
        source.write_text(black.replace("000000", "ff0000"))
        check("R-WIN-04 idle save displayed within 1 s", wait_for(lambda: color() == b"\xff\x00\x00", 1))
        check("R-HOT-01 no error on clean edit", not error_banner())
        source.write_text("col {")
        check("R-HOT-01 parse error shows banner", wait_for(error_banner, 1))
        check("R-HOT-01 parse error keeps view", color() == b"\xff\x00\x00" and white_text())
        source.write_text(black.replace("000000", "ff0000"))
        check("R-HOT-01 reverting clears banner", wait_for(lambda: not error_banner(), 1))
        source.write_text("col bg: #00ff00 { unknown_widget }")
        check("R-HOT-01 validation error shows banner", wait_for(error_banner, 1))
        check("R-HOT-01 validation error keeps view", color() == b"\xff\x00\x00" and white_text())
        source.unlink()
        time.sleep(0.4)
        source.write_text(black.replace("000000", "00ff00"))
        check("R-HOT-01 recovers after deletion", wait_for(lambda: color() == b"\x00\xff\x00", 1))
        counter = """$state count = 0
col bg: #0000ff {
    button "Increment" w: 200px h: 60px @click: inc
    if $count > 0 { el bg: #ff0000 }
}"""
        source.write_text(counter)
        check("R-HOT-01 counter loaded", wait_for(lambda: color() == b"\x00\x00\xff", 1))
        subprocess.run(["xdotool", "mousemove", "--window", window, "40", "30", "click", "1"], check=True)
        check("R-HOT-01 handler changes state", wait_for(lambda: color() == b"\xff\x00\x00", 1))
        source.write_text("col {")
        check("R-HOT-01 invalid save retains counter",
              wait_for(error_banner, 1) and color() == b"\xff\x00\x00")
        source.write_text(counter.replace("Increment", "Add").replace("ff0000", "00ff00"))
        check("R-HOT-01 structural edit adopts state", wait_for(lambda: color() == b"\x00\xff\x00", 1))
    finally:
        process.terminate()
        process.wait(timeout=5)

    bad = work / "bad.mosaic"
    bad.write_text('col {\n    text "widht"\n    el widht: 120px\n}')
    for name, args, expected, diagnostic in [
        ("missing file", [work / "missing.mosaic"], 1, "missing.mosaic:1:1:"),
        ("wrong attribute", [bad], 1, "bad.mosaic:3:8:"),
        ("valid file", [source], 0, ""),
        ("sample", [], 0, ""),
    ]:
        try:
            result = subprocess.run([binary, "--once", *args], timeout=12, stderr=subprocess.PIPE, text=True)
            if result.stderr:
                print(result.stderr.strip())
            check(f"R-HOT-01 --once {name}", result.returncode == expected and diagnostic in result.stderr)
        except subprocess.TimeoutExpired:
            check(f"R-HOT-01 --once {name}", False)
    if failures:
        sys.exit(", ".join(failures))


if __name__ == "__main__":
    if len(sys.argv) == 3:
        check_window(sys.argv[1], Path(sys.argv[2]))
    else:
        with tempfile.TemporaryDirectory() as work:
            os.environ.update(SDL_VIDEODRIVER="x11", SDL_VIDEO_DRIVER="x11",
                              VK_DRIVER_FILES=os.environ["MOSAIC_LVP_ICD"])
            sys.exit(subprocess.call(["xvfb-run", "-a", "-s", f"-screen 0 1400x1000x24 -fbdir {work}",
                                      sys.executable, __file__, sys.argv[1], work]))
