"""Reusable desktop scenarios. Drivers must implement every operation a scenario uses."""

import argparse
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from driver import TIMEOUT_SECONDS


def check(ok, message):
    if not ok:
        raise AssertionError(message)


def slider_drag(driver, bins, shots):
    """R-WIN-01: a held slider keeps following the pointer after its first change."""
    # "Bezel width (18.5 px)" above the slider, clear of the pointer.
    label = (700, 160, 160, 16)
    with driver.launch(bins / "glass_mosaic", "Dynamic refracting glass studio", shots) as app:
        start = app.settled("glass-0-start")
        # Cocoa constrains the 1200 px studio to the runner's 1024 px screen.
        if start.width == 1024:
            label = (600, 158, 160, 20)
            right, middle, left, y = 920, 820, 720, 200
        else:
            right, middle, left, y = 1010, 915, 820, 207
        app.move(right, y)
        app.button(True)
        pressed = app.settled("glass-1-pressed")
        check(pressed.crop(label) != start.crop(label), "pressing the slider did not change its value")
        app.move(middle, y)
        moved = app.settled("glass-2-moved")
        check(moved.crop(label) != pressed.crop(label), "the slider stopped following after its first change")
        app.move(left, y)
        again = app.settled("glass-3-moved-again")
        check(again.crop(label) != moved.crop(label), "the slider stopped following after its second change")
        app.button(False)
        app.move(right, y)
        released = app.settled("glass-4-released")
        check(released.crop(label) == again.crop(label), "the slider followed the pointer after its release")


def counter_zoom(driver, bins, shots):
    """R-WIN-02: Ctrl+= zooms the window and leaves the count alone."""
    window = (0, 0, 640, 520)
    with driver.launch(bins / "counter_mosaic", "Counter", shots) as app:
        start = app.settled("counter-0-start")
        app.key("ctrl+equal")
        zoomed = app.settled("counter-1-zoomed")
        check(zoomed.crop(window) != start.crop(window), "Ctrl+= did not zoom")
        app.key("ctrl+0")
        unzoomed = app.settled("counter-2-unzoomed")
        check(unzoomed.crop(window) == start.crop(window), "Ctrl+= changed the count")
        app.key("equal")
        counted = app.settled("counter-3-counted")
        check(counted.crop(window) != start.crop(window), "= did not count")


# App, window title, a point on the title bar and one on a control inside it.
TITLE_BARS = (
    ("music_app", "Vesper", (200, 75), (650, 80)),
    ("dashboard_app", "Relay", (450, 49), (810, 49)),
    ("text_editor_app", "Nocturne", (640, 19), (1220, 19)),
)


def title_bars(driver, bins, shots):
    """R-PLT-02: a press on a title bar moves the window, and one on its controls does not."""
    for name, title, bar, control in TITLE_BARS:
        with driver.launch(bins / name, title, shots) as app:
            moves = app.move_requests()

            def press(point):
                app.click(*point)

            # The regions follow the first layout, which may come after the window.
            deadline = time.monotonic() + TIMEOUT_SECONDS
            press(bar)
            while not moves.take(0.5):
                check(time.monotonic() < deadline, f"{name}: the title bar does not move the window")
                press(bar)
            # A slow start answers several presses at once.
            while moves.take(0.5): pass
            press(control)
            check(not moves.take(0.5), f"{name}: a control moves the window")
            press(bar)
            check(moves.take(5), f"{name}: the title bar stopped moving the window")


def counter_frame(frame, scale):
    def region(x, y, w, h):
        return tuple(round(v * scale) for v in (x, y, w, h))

    def near(rgb, target):
        return all(abs(c - t) <= 6 for c, t in zip(rgb, target))

    check((frame.width, frame.height) == region(0, 0, 640, 520)[2:], "wrong counter size or scale")
    background = frame.colors(region(10, 10, 80, 60))
    check(all(near(c, (30, 30, 46)) for c in background), "unexpected counter background")
    button = frame.colors(region(380, 388, 52, 23))
    check(sum(near(c, (137, 180, 250)) for c in button) > 400 * scale**2, "missing blue +1 button")
    # Require both solid ink and a range of partial coverages on the flat heading background.
    text = list(frame.colors(region(195, 91, 250, 36)))
    check(sum(near(c, (205, 214, 244)) for c in text) > 100 * scale**2, "missing heading")
    edges = {r for r, g, b in text if 50 < r < 185 and r < g < b}
    check(len(edges) >= 16, "missing antialiased heading edges")


def counter_click(driver, bins, shots, scale=1):
    with driver.launch(bins / "counter_mosaic", "Counter", shots) as app:
        app.move(8, 490)
        before = app.settled("before-click")
        counter_frame(before, scale)
        app.click(405, 400)
        app.move(8, 490)
        after = app.settled("after-click")
        counter_frame(after, scale)
        # Exclude only the digits and their doubled value, leaving every other pixel checked.
        x, y, w, h = (round(n * scale) for n in (250, 175, 140, 165))
        for box in [(0, 0, before.width, y), (0, y, x, h), (x+w, y, before.width-x-w, h),
                    (0, y+h, before.width, before.height-y-h)]:
            check(before.crop(box) == after.crop(box), f"unexpected change outside counter in {box}")
        for box in [(x, y, w, h * 2 // 3), (x, y + h * 2 // 3, w, h // 3)]:
            check(before.crop(box) != after.crop(box), f"click did not update {box}")
        app.resize(720, 560)
        resized = app.settled("resized")
        check((resized.width, resized.height) == (round(720*scale), round(560*scale)), "resize failed")
        app.resize(640, 520)
        check(app.settled("restored").pixels == after.pixels, "resize lost counter state")


def probe_input(driver, bins, shots, pasteboard=None):
    """Use the OS selection clipboard while the probe's backdrop continues animating."""
    with driver.launch(bins / "platform_probe", "Platform Probe", shots) as app:
        def ready():
            frame = app.screenshot()
            if (frame.width, frame.height) != (640, 640):
                return False
            marker = next(frame.colors((6, 6, 1, 1)))
            return all(abs(c - t) <= 4 for c, t in zip(marker, (64, 233, 176)))

        check(wait_for(ready, TIMEOUT_SECONDS), "probe did not present its safe-area marker")
        field, label = (25, 122, 240, 33), (100, 74, 150, 22)

        def press():
            """Takes the focus and its blinking caret out of the field. The new count shows that the
            app has drawn all earlier input, which can take a while on a software adapter."""
            before = app.screenshot().crop(label)
            app.click(50, 80)
            check(wait_for(lambda: app.screenshot().crop(label) != before, TIMEOUT_SECONDS), "+1 did not react")

        def focus():
            """Waits for the caret. Windows makes no text of keys that arrive before the field has the focus."""
            before = app.screenshot().crop(field)
            app.click(100, 140)
            check(wait_for(lambda: app.screenshot().crop(field) != before, TIMEOUT_SECONDS), "the field did not react")

        press()
        initial = app.settled("probe-empty", field).crop(field)
        focus()
        app.type("platform")
        press()
        typed = app.settled("probe-typed", field).crop(field)
        check(typed != initial, "typing did not replace the placeholder")
        focus()
        app.key("ctrl+a")
        app.key("ctrl+x")
        press()
        check(wait_for(lambda: app.screenshot().crop(field) == initial, 5), "selection did not clear the field")
        focus()
        if pasteboard:
            pasteboard("platform")
        app.key("ctrl+v")
        press()
        check(wait_for(lambda: app.screenshot().crop(field) == typed, 5), "paste did not restore the typed text")


def native_dump(driver, bins, work):
    # The native PPM hook captures frame five. Keep rendering during key injection.
    frame = work / "counter.ppm"
    env = dict(os.environ, MOSAIC_DUMP_PPM=str(frame))
    with driver.launch(bins / "counter_mosaic", "Mosaic .* Counter", None, "--frames", "15", env=env) as app:
        app.key("equal")
        check(app.wait(30) == 0, "counter exited unsuccessfully")
    subprocess.run([sys.executable, Path(__file__).parents[1] / "assert-ppm.py", frame], check=True)


def counter_keys(driver, bins, shots, expanded=(900, 700)):
    """Keys, resizes and Escape reach the counter through a compositor without a pointer."""
    count, doubled = (250, 175, 140, 110), (250, 285, 140, 55)
    with driver.launch(bins / "counter_mosaic", "Counter", shots) as app:
        before = app.settled("keys-0-start")
        counter_frame(before, 1)
        app.key("equal")
        check(wait_for(lambda: app.screenshot().crop(count) != before.crop(count), TIMEOUT_SECONDS), "= did not count")
        after = app.settled("keys-1-counted")
        counter_frame(after, 1)
        check(after.crop(doubled) != before.crop(doubled), "= did not update the doubled value")

        def resized(width, height):
            app.resize(width, height)

            def ready():
                frame = app.screenshot()
                return (frame.width, frame.height) == (width, height)

            check(wait_for(ready, TIMEOUT_SECONDS), f"no resize to {width}x{height}")

        resized(*expanded)
        large = app.settled("keys-2-resized")
        # The app must paint the area that the window gained.
        corner = large.colors((expanded[0] - 60, expanded[1] - 60, 50, 50))
        check(all(abs(c - t) <= 6 for rgb in corner for c, t in zip(rgb, (30, 30, 46))), "the larger window is not painted")
        resized(640, 520)
        check(wait_for(lambda: app.screenshot().pixels == after.pixels, TIMEOUT_SECONDS), "resize lost counter state")
        app.key("Escape")
        check(app.wait(TIMEOUT_SECONDS) == 0, "counter did not close cleanly")


def wayland(bins, shots, work):
    """Launch, frame content, keys, resize and validation of every native example on Sway."""
    from wayland import Wayland, session
    scripts = Path(__file__).parents[1]
    with session():
        frame = work / "counter.ppm"
        subprocess.run([bins / "counter_mosaic", "--frames", "30"], check=True, timeout=60,
                       env=dict(os.environ, MOSAIC_DUMP_PPM=str(frame)))
        subprocess.run([sys.executable, scripts / "assert-ppm.py", frame], check=True)
        counter_keys(Wayland, bins, shots)
        print("ok counter_keys", flush=True)
        subprocess.run([scripts / "validate-examples.sh", "--wayland"], check=True)


def accessibility(driver, binary):
    with driver.launch(binary, "Counter") as app:
        tree = app.accessibility()
        button = tree.wait_for("+1")
        bounds = tree.assert_button(button)
        tree.wait_for("Doubled: 0")
        tree.activate(button)
        tree.wait_for("Doubled: 2")
        print(f"R-A11Y-02 passed. +1 button {bounds} changed Doubled from 0 to 2.")
        tree.reconnect()
        tree.wait_for("Doubled: 2")
        tree.activate(tree.wait_for("Reset"))
        tree.wait_for("Doubled: 0")
        print("Reactivation restored the changed state and Reset returned Doubled to 0.")
        app.key("Escape")
        check(app.wait(5) == 0, "counter did not close cleanly")


def probe_accessibility(driver, binary, adapter):
    with driver.launch(binary, "Platform Probe") as app:
        tree = app.accessibility()
        tree.wait_for("Doubled: 0")
        button = tree.wait_for("+1")
        tree.assert_button(button)
        tree.activate(button)
        tree.wait_for("Doubled: 2")
        status = next((name for name in tree.names() if "lifecycle " in name), "")
        check(all(value in status for value in ("640.0×640.0", "scale 1.0", "safe 0.0,0.0,0.0,0.0",
                                                "lifecycle 0", adapter)), f"unexpected probe status {status!r}")
        print("Probe accessible status", status.replace("\n", " "))
        app.key("Escape")
        check(app.wait(5) == 0, "probe did not close cleanly")


def wait_for(predicate, seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.02)
    return False


def preview(driver, binary, work):
    source = work / "preview.mosaic"
    black = 'col bg: #000000 { text "TEST LABEL" font_size: 38 color: #ffffff }'
    source.write_text(black)
    failures = []

    def check(name, passed):
        print(name, "PASS" if passed else "FAIL", flush=True)
        if not passed:
            failures.append(name)

    with driver.launch(binary, "Live .mosaic Preview", None, source) as app:
        start = app.screenshot()
        sample = start.width // 3, start.height // 2

        def color(frame=None):
            if frame is None:
                return app.pixel(*sample)
            return frame.crop((*sample, 1, 1))[:3][::-1]

        def error_banner(frame=None):
            frame = frame or app.screenshot()
            return sum(r > g + 40 and b > 70 for r, g, b in
                       frame.colors((16, frame.height - 38, 284, 32))) > 60

        def retained_view():
            frame = app.screenshot()
            return error_banner(frame) and color(frame) == b"\xff\x00\x00" and white_text(frame)

        def white_text(frame=None):
            return sum(c == (255, 255, 255) for c in (frame or app.screenshot()).colors((0, 0, 300, 80))) > 100

        check("R-WIN-03 white label in content", wait_for(white_text, 5))
        assert color() == b"\x00\x00\x00", color()
        time.sleep(0.5)
        source.write_text(black.replace("000000", "ff0000"))
        check("R-WIN-04 idle save displayed within 1 s", wait_for(lambda: color() == b"\xff\x00\x00", 1))
        check("R-HOT-01 no error on clean edit", not error_banner())
        source.write_text("col {")
        check("R-HOT-01 parse error shows banner", wait_for(error_banner, 1))
        check("R-HOT-01 parse error keeps view", wait_for(retained_view, 1))
        source.write_text(black.replace("000000", "ff0000"))
        check("R-HOT-01 reverting clears banner", wait_for(lambda: not error_banner(), 1))
        source.write_text("col bg: #00ff00 { unknown_widget }")
        check("R-HOT-01 validation error shows banner", wait_for(error_banner, 1))
        check("R-HOT-01 validation error keeps view", wait_for(retained_view, 1))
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
        app.click(40, 30)
        check("R-HOT-01 handler changes state", wait_for(lambda: color() == b"\xff\x00\x00", 1))
        source.write_text("col {")
        check("R-HOT-01 invalid save retains counter",
              wait_for(error_banner, 1) and color() == b"\xff\x00\x00")
        source.write_text(counter.replace("Increment", "Add").replace("ff0000", "00ff00"))
        check("R-HOT-01 structural edit adopts state", wait_for(lambda: color() == b"\x00\xff\x00", 1))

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
            if result.returncode != expected:
                print(f"--once {name} exited with {result.returncode}, expected {expected}")
            if result.stderr:
                print(result.stderr.strip())
            check(f"R-HOT-01 --once {name}", result.returncode == expected and diagnostic in result.stderr)
        except subprocess.TimeoutExpired:
            check(f"R-HOT-01 --once {name}", False)
    if failures:
        sys.exit(", ".join(failures))


def macos(bins, shots, work):
    from macos import MacOS, metal_examples, pasteboard

    # Leave space for the menu bar and Dock on the runner's 1024x768 display.
    slider_drag(MacOS, bins, shots)
    print("ok slider_drag")
    counter_click(MacOS, bins, shots)
    print("ok counter_click and resize")
    counter_keys(MacOS, bins, shots, (720, 560))
    print("ok counter_keys")
    counter_zoom(MacOS, bins, shots)
    print("ok counter_zoom")
    accessibility(MacOS, bins / "counter_mosaic")
    probe_accessibility(MacOS, bins / "platform_probe", "Apple")
    probe_input(MacOS, bins, shots, pasteboard)
    print("ok probe_input and pasteboard")
    preview(MacOS, bins / "mosaic_preview", work)
    metal_examples(bins, work)
    with MacOS.launch(bins / "platform_probe", "Platform Probe") as app:
        app.open_url()
        print("ok open_url")


def windows(bins, shots, work):
    import windows as win32
    from windows import Windows
    os.environ["MOSAIC_THEME"] = "dark"
    failures = 0

    def run(name, scenario, *args):
        nonlocal failures
        try:
            scenario(*args)
            print(f"ok {name}", flush=True)
        except (AssertionError, RuntimeError, OSError, subprocess.SubprocessError, SystemExit) as e:
            failures += 1
            print(f"FAILED {name}: {e}", flush=True)

    def open_url():
        with Windows.launch(bins / "platform_probe.exe", "Platform Probe") as app:
            app.open_url()

    # The scaled windows need this much room.
    with win32.desktop(1920, 1080):
        for scenario in (counter_click, counter_keys, counter_zoom, slider_drag):
            run(scenario.__name__, scenario, Windows, bins, shots)
        run("probe_input and clipboard", probe_input, Windows, bins, shots, win32.pasteboard)
        run("accessibility", accessibility, Windows, bins / "counter_mosaic.exe")
        run("probe_accessibility", probe_accessibility, Windows, bins / "platform_probe.exe", "Microsoft Basic Render Driver")
        run("slider_values", win32.slider_values, bins)
        run("title_bars", win32.title_bars, TITLE_BARS, bins)
        run("minimize", win32.minimize, bins, shots)
        run("scaling", win32.scaling, bins, shots, counter_frame, counter_click, accessibility)
        run("preview", preview, Windows, bins / "mosaic_preview.exe", work)
        run("d3d12_examples", win32.d3d12_examples, bins)
        run("open_url", open_url)
    sys.exit(failures > 0)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("suite", choices=["dump", "windows", "preview", "accessibility", "wayland", "macos",
                                          "windows-desktop"])
    parser.add_argument("path", nargs="?", default="build", type=Path)
    parser.add_argument("--shots", type=Path)
    parser.add_argument("--probe", type=Path)
    options = parser.parse_args()
    if not __debug__:
        raise SystemExit("window checks require Python assertions")
    if options.shots:
        options.shots.mkdir(parents=True, exist_ok=True)
    for suite, platform, run in (("macos", "darwin", macos), ("windows-desktop", "win32", windows)):
        if options.suite == suite and sys.platform == platform:
            with tempfile.TemporaryDirectory() as work:
                return run(options.path, options.shots, Path(work))
    if sys.platform != "linux" or options.suite in ("macos", "windows-desktop"):
        raise SystemExit(f"no {options.suite} driver for {sys.platform}")
    if options.suite == "wayland":
        with tempfile.TemporaryDirectory() as work:
            return wayland(options.path, options.shots, Path(work))
    from x11 import X11, PIXELS, run_in_xvfb, isolated_accessibility
    if options.suite == "accessibility" and "MOSAIC_PRIVATE_ATSPI" not in os.environ:
        return isolated_accessibility()
    if PIXELS not in os.environ:
        sys.exit(run_in_xvfb())
    if options.suite == "accessibility":
        os.environ["LD_LIBRARY_PATH"] = os.environ.pop("MOSAIC_TEST_LIBS")
        accessibility(X11, options.path)
        if options.probe:
            probe_accessibility(X11, options.probe, "llvmpipe")
        return
    with tempfile.TemporaryDirectory() as work:
        if options.suite == "dump":
            return native_dump(X11, options.path, Path(work))
        if options.suite == "preview":
            return preview(X11, options.path, Path(work))
    failures = 0
    for scenario in (slider_drag, counter_zoom, counter_click, probe_input, title_bars):
        try:
            scenario(X11, options.path, options.shots)
            print(f"ok {scenario.__name__}")
        except (AssertionError, RuntimeError, subprocess.TimeoutExpired) as e:
            failures += 1
            print(f"FAILED {scenario.__name__}: {e}")
    sys.exit(failures > 0)


if __name__ == "__main__":
    main()
