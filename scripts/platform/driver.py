"""One OS window per driver. Coordinates are logical, captures are physical BGRA8."""

from contextlib import contextmanager
import struct
import time
import zlib
from pathlib import Path

TIMEOUT_SECONDS = 20


class Accessibility:
    def wait_for(self, name):
        raise NotImplementedError

    def names(self):
        raise NotImplementedError

    def assert_button(self, node):
        raise NotImplementedError

    def activate(self, node):
        raise NotImplementedError

    def reconnect(self):
        raise NotImplementedError


class Driver:
    # How long a frame has to stay the same to count as the last one.
    REST_SECONDS = 0.6

    @classmethod
    @contextmanager
    def launch(cls, binary, title, shots=None, *args, env=None):
        app = cls()
        app.shots = shots
        app.start(binary, args, env)
        try:
            app.find_window(title)
            yield app
        finally:
            app.close()

    def start(self, binary, args, env):
        raise NotImplementedError

    def find_window(self, title):
        raise NotImplementedError

    def key(self, key):
        raise NotImplementedError

    def move(self, x, y):
        raise NotImplementedError

    def button(self, down):
        raise NotImplementedError

    def click(self, x, y):
        self.move(x, y)
        self.button(True)
        self.button(False)

    def type(self, text):
        raise NotImplementedError

    def resize(self, width, height):
        raise NotImplementedError

    def screenshot(self):
        raise NotImplementedError

    def pixel(self, x, y):
        return self.screenshot().crop((x, y, 1, 1))[:3][::-1]

    def move_requests(self):
        raise NotImplementedError

    def accessibility(self) -> Accessibility:
        raise NotImplementedError

    def wait(self, seconds):
        raise NotImplementedError

    def close(self):
        raise NotImplementedError

    def settled(self, name, region=None):
        """Wait for a stable frame without forcing extra redraws."""
        def sample(frame):
            return frame.crop(region) if region else frame.pixels

        deadline = time.monotonic() + TIMEOUT_SECONDS
        last, since = self.screenshot(), time.monotonic()
        # The Xvfb cursor can be visible on a black screen for several
        # seconds before the first present. Require more than cursor-sized ink.
        while time.monotonic() - since < self.REST_SECONDS or not last.has_content():
            if time.monotonic() > deadline:
                raise RuntimeError(f"{name}: the window never came to rest")
            time.sleep(0.05)
            now = self.screenshot()
            if sample(now) != sample(last):
                last, since = now, time.monotonic()
        if self.shots:
            last.save_png(self.shots / f"{name}.png")
        return last


class Frame:
    def __init__(self, width, height, pixels):
        self.width, self.height, self.stride = width, height, width * 4
        if width <= 0 or height <= 0 or len(pixels) != height * self.stride:
            raise ValueError(f"invalid capture {width}x{height}")
        self.pixels = pixels

    def has_content(self):
        return self.pixels.count(self.pixels[:4]) < self.width * self.height - 1024

    def crop(self, box):
        x, y, w, h = box
        if x < 0 or y < 0 or x + w > self.width or y + h > self.height:
            raise ValueError(f"crop {box} outside capture {self.width}x{self.height}")
        return b"".join(self.pixels[r * self.stride + 4 * x : r * self.stride + 4 * (x + w)]
                        for r in range(y, y + h))

    def colors(self, box):
        pixels = self.crop(box)
        return zip(pixels[2::4], pixels[1::4], pixels[0::4])

    def save_png(self, path):
        rows = bytearray()
        for y in range(self.height):
            row = self.pixels[y * self.stride : y * self.stride + 4 * self.width]
            rgb = bytearray(3 * self.width)
            rgb[0::3], rgb[1::3], rgb[2::3] = row[2::4], row[1::4], row[0::4]
            rows += b"\0" + rgb

        def chunk(kind, body):
            return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))

        size = struct.pack(">IIBBBBB", self.width, self.height, 8, 2, 0, 0, 0)
        body = zlib.compress(bytes(rows), 1)
        Path(path).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", size) + chunk(b"IDAT", body) + chunk(b"IEND", b""))
