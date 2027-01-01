"""Run the arm64 platform probe on an unlocked Android test device (adb and Pillow)."""

import argparse
from io import BytesIO
from pathlib import Path
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

from PIL import Image

from driver import Accessibility, Driver, Frame
from scenarios import check

PACKAGE = "com.mosaic.platform_probe"
ACTIVITY = f"{PACKAGE}/org.libsdl.app.SDLActivity"
SELFTEST = "SELFTEST executed=6 failed=0"


def adb(*args, timeout=30):
    return subprocess.check_output(["adb", *map(str, args)], timeout=timeout)


def shell(*args):
    return adb("shell", *args).decode().strip()


def until(predicate, message, seconds=45):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = predicate()
        if result:
            return result
        time.sleep(0.3)
    raise AssertionError(message)


def bounds(node):
    x, y, right, bottom = map(int, re.findall(r"-?\d+", node["bounds"]))
    check(right > x and bottom > y, f"empty accessibility bounds {node}")
    return x, y, right - x, bottom - y


class Android(Driver):
    def start(self, binary, args, env):
        check(not args and not env, "Android launches the installed Activity without desktop arguments")
        abis = shell("getprop", "ro.product.cpu.abilist")
        print("Device ABIs", abis)
        check("arm64-v8a" in abis.split(","), "device cannot run the arm64 APK")
        self.shots = self.shots or Path("build/android/shots")
        self.shots.mkdir(parents=True, exist_ok=True)
        check("Success" in adb("install", "-r", binary, timeout=120).decode(), "APK install failed")
        shell("am", "force-stop", PACKAGE)
        self.rotation = shell("settings", "get", "system", "user_rotation")
        self.auto = shell("settings", "get", "system", "accelerometer_rotation")
        self.scale = 1
        self.pid = None
        self.memory("before launch")
        with (self.shots / "logcat.txt").open("wb") as stream:
            self.logger = subprocess.Popen(["adb", "logcat", "-T", "1", "-v", "threadtime"], stdout=stream)

    def logs(self):
        check(self.logger.poll() is None, "lost logcat stream")
        logs = (self.shots / "logcat.txt").read_text(errors="replace")
        # Preinstalled apps crash on their own, so match only the probe. SDL renames its main
        # thread, so a native crash names the process SDLActivity: use the pid instead.
        # A kill by lmkd leaves no crash report, only the last two messages.
        package = re.escape(PACKAGE)
        failure = re.search(
            rf"^\S+ \S+ +{self.pid} .*(?:FATAL EXCEPTION|Fatal signal|Mosaic callback trapped)"
            rf"|\bANR in {package}\b|lowmemorykiller: Kill '{package}'"
            rf"|Process {package} \(pid {self.pid}\) has died", logs, re.M)
        if failure:
            raise AssertionError(logs[failure.start():failure.start()+400])
        return logs

    def memory(self, when):
        info = dict(re.findall(r"^(\w+): +(\d+) kB$", shell("cat", "/proc/meminfo"), re.M))
        print(f"Memory {when}:", *(f"{key} {int(info[key])//1024} MB"
                                   for key in ("MemTotal", "MemAvailable", "SwapFree")))

    def launch_activity(self):
        result = shell("am", "start", "-W", "-n", ACTIVITY)
        check("Status: ok" in result, result)
        pid = shell("pidof", PACKAGE)
        check(pid and self.pid in (None, pid), f"app restarted {self.pid} -> {pid}")
        self.pid = pid
        print("Activity ready, pid", pid)

    def find_window(self, title):
        shell("wm", "user-rotation", "lock", 0)
        self.launch_activity()
        until(lambda: re.search(rf"\s{self.pid}\s+.*{SELFTEST}$", self.logs(), re.M),
              "missing probe self-test", 90)
        print(SELFTEST)

    def key(self, key):
        shell("input", "keyevent", key)

    def click(self, x, y):
        shell("input", "tap", round(x * self.scale), round(y * self.scale))

    def type(self, text):
        check(text.isalnum(), "probe accepts alphanumeric input")
        shell("input", "text", text)

    def swipe(self, x, start, end):
        shell("input", "swipe", round(x*self.scale), round(start*self.scale), round(end*self.scale), 450)

    def screenshot(self, name="latest"):
        png = adb("exec-out", "screencap", "-p")
        (self.shots / f"{name}.png").write_bytes(png)
        image = Image.open(BytesIO(png)).convert("RGBA")
        return Frame(*image.size, image.tobytes("raw", "BGRA"))

    def accessibility(self):
        return UiAutomator(self)

    def close(self):
        failed = sys.exc_info()[0] is not None
        try:
            self.memory("after failure" if failed else "at exit")
            self.screenshot("last")
            if not failed:
                self.logs()
                check(shell("pidof", PACKAGE) == self.pid, "process lost")
        finally:
            self.logger.terminate()
            self.logger.wait(timeout=5)
            shell("am", "force-stop", PACKAGE)
            shell("wm", "user-rotation", "lock", self.rotation)
            if self.auto == "1":
                shell("wm", "user-rotation", "free")


class UiAutomator(Accessibility):
    def __init__(self, app):
        self.app = app

    def snapshot(self, name="hierarchy", *expected):
        # A failed dump must never reuse the previous XML.
        path = "/data/local/tmp/mosaic-probe.xml"

        def fresh():
            self.app.logs()
            shell("rm", "-f", path)
            if "dumped to" not in shell("uiautomator", "dump", path):
                return None
            xml = adb("exec-out", "cat", path)
            (self.app.shots / f"{name}.xml").write_bytes(xml)
            root = ET.fromstring(xml)
            # Android's first fullscreen launch puts a system tutorial above SDL.
            if root.find(".//node[@resource-id='android:id/immersive_cling_title']") is not None:
                ok = root.find(".//node[@resource-id='android:id/ok'][@package='android']")
                x, y, w, h = bounds(ok.attrib)
                shell("input", "tap", x+w//2, y+h//2)
                return None
            nodes = {value: node.attrib for node in root.iter("node")
                     if node.get("package") == PACKAGE
                     for value in (node.get("text"), node.get("content-desc")) if value}
            if all(value in nodes for value in expected):
                return nodes

        return until(fresh, f"{name}: hierarchy missing {expected}")

    def names(self):
        return self.snapshot().keys()

    def wait_for(self, name):
        return self.snapshot("hierarchy", name)[name]

    def assert_button(self, node):
        # AccessKit exposes ACTION_CLICK without setting the legacy clickable flag.
        check(node["class"] == "android.widget.Button" and node["enabled"] == "true", node)
        return bounds(node)

    def activate(self, node):
        # adb input takes physical coordinates from the UI Automator bounds.
        x, y, w, h = self.assert_button(node)
        self.app.click((x + w/2) / self.app.scale, (y + h/2) / self.app.scale)

    def reconnect(self):
        # Each uiautomator process creates its own UiAutomation connection.
        self.snapshot()


def probe_frame(app, name, tree):
    status = next((value for value in tree if "lifecycle " in value), "")
    match = re.search(r"([\d.]+)×([\d.]+)\s+scale ([\d.]+)\s+safe ([\d.]+),[\d.]+,[\d.]+,([\d.]+)", status)
    check(match, f"missing accessible probe metrics {status!r}")
    width, height, app.scale, top, left = map(float, match.groups())

    def region(x, y, w, h):
        return tuple(round(v * app.scale) for v in (left+x, top+y, w, h))

    def near(rgb, target):
        return all(abs(c - t) <= 6 for c, t in zip(rgb, target))

    def presented():
        # The accessibility update can precede the first compositor frame.
        app.logs()
        frame = app.screenshot(name)
        if (frame.width, frame.height) != (round(width*app.scale), round(height*app.scale)):
            return None
        if all(near(c, (64, 233, 176)) for c in frame.colors(region(3, 3, 6, 6))):
            return frame

    frame = until(presented, f"{name}: no frame matching size and safe-area marker for {status}")
    check(all(near(c, (16, 25, 41)) for c in frame.colors(region(4, 25, 10, 30))),
          f"{name}: wrong background")
    button = frame.colors(bounds(tree["+1"]))
    check(sum(near(c, (137, 180, 250)) or near(c, (180, 220, 255)) for c in button) > 800*app.scale**2,
          f"{name}: missing blue button")
    title = list(frame.colors(region(18, 18, 220, 36)))
    edges = {r for r, g, b in title if 40 < r < 215 and r < g < b}
    check(len(edges) >= 16 and sum(near(c, (231, 238, 251)) for c in title) > 80*app.scale**2,
          f"{name}: missing antialiased heading")
    print(name, status.replace("\n", " "), "heading edge levels", len(edges))
    return frame


def exercise(app):
    ui = app.accessibility()
    before = ui.snapshot("before", "+1", "Doubled: 0", "Platform probe")
    button = before["+1"]
    start = probe_frame(app, "before", before)
    ui.activate(button)
    after = ui.snapshot("after", "+1", "Doubled: 2")
    counted = probe_frame(app, "after", after)

    def counter_box(tree, value):
        # The label stretches to fill the row. Compare only the text across rotations.
        x, y, w, h = bounds(tree[f"Doubled: {value}"])
        return x, y, min(w, round(110*app.scale)), h

    digits = counter_box(before, 0)
    reference = counted.crop(counter_box(after, 2))

    def counter_delta(pixels):
        check(len(pixels) == len(reference), "counter label resized unexpectedly")
        return max(abs(a - b) for a, b in zip(pixels, reference))

    check(counter_delta(start.crop(digits)) > 100, "tap did not change counter pixels")
    # The glass panel animates independently. Compare the static header and field.
    field = bounds(next(n for n in before.values() if n["class"] == "android.widget.EditText"))
    for box in (bounds(before["Platform probe"]), field, bounds(before["Open link"])):
        check(start.crop(box) == counted.crop(box), f"unexpected change outside counter in {box}")
    print("Tapped accessible +1", button["bounds"], "Doubled: 0 -> Doubled: 2, pixels changed")

    x, y, w, h = field
    app.click((x+w/2)/app.scale, (y+h/2)/app.scale)
    ui.snapshot("focused", "Type, select and paste")
    app.type("platform")
    ui.snapshot("typed", "platform", "Doubled: 2")
    typed = app.screenshot("typed")
    check(typed.crop(field) != counted.crop(field), "text field did not repaint")
    # Stay in touch mode. A hardware BACK key can leave Android's default
    # focus highlight over the whole SDL surface after closing the keyboard.
    x, y, w, h = bounds(before["Platform probe"])
    app.click((x + w/2) / app.scale, (y + h/2) / app.scale)
    ready = ui.snapshot("scroll", "Scroll samples", "platform")
    x, y, w, h = bounds(ready["Scroll samples"])
    listing = (x, y, w, h)
    old = app.screenshot("scroll").crop(listing)
    app.swipe((x+w/2)/app.scale, (y+h*0.8)/app.scale, (y+h*0.2)/app.scale)
    until(lambda: app.screenshot("swiped").crop(listing) != old, "swipe did not scroll the list")
    print("Text and swipe passed")

    app.memory("before HOME")
    offset = len(app.logs())
    app.key("KEYCODE_HOME")
    until(lambda: "PROBE suspended" in app.logs()[offset:], "HOME did not suspend")
    until(lambda: "surfaceDestroyed" in app.logs()[offset:], "SDL surface was not destroyed")
    app.launch_activity()
    until(lambda: re.search("PROBE resumed.*PROBE surface restored", app.logs()[offset:], re.S),
          "no successful presentation after resume")
    for rotation, name in [(0, "returned"), (1, "landscape"), (0, "portrait")]:
        shell("wm", "user-rotation", "lock", rotation)

        def rotated():
            frame = app.screenshot()
            return (frame.width > frame.height) == bool(rotation)

        until(rotated, f"{name}: rotation failed")
        tree = ui.snapshot(name, "+1", "Doubled: 2", "platform")
        frame = probe_frame(app, name, tree)
        # A new viewport changes SwiftShader's subpixel coverage at glyph edges.
        # Require the exact accessible value above and the same visible glyphs.
        delta = counter_delta(frame.crop(counter_box(tree, 2)))
        check(delta <= 16, f"{name}: counter pixels lost (maximum difference {delta})")

    offset = len(app.logs())
    shell("am", "send-trim-memory", PACKAGE, "RUNNING_LOW")
    until(lambda: "PROBE low memory" in app.logs()[offset:], "memory warning not delivered")
    probe_frame(app, "trim", ui.snapshot("trim", "+1", "Doubled: 2", "platform"))
    print("HOME, surface destruction and recreation, rotation and trim passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("--shots", type=Path, default=Path("build/android/shots"))
    parser.add_argument("--page-size", type=int, choices=[4096, 16384], required=True)
    options = parser.parse_args()
    pages = int(shell("getconf", "PAGE_SIZE"))
    print("Device page size", pages)
    check(pages == options.page_size, "unexpected device page size")
    with Android.launch(options.apk, "Platform Probe", options.shots) as device:
        exercise(device)
