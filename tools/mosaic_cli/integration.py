"""Install a local release, then exercise the CLI as a downstream desktop app."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
WINDOWS = sys.platform == "win32"
EXE = ".exe" if WINDOWS else ""
HOST = sorted(p.name for p in (ROOT / "web").glob("*.js") if not p.name.endswith(".test.js"))


def run(*args, cwd=ROOT, env=None, ok=True):
    result = subprocess.run(args, cwd=cwd, env=env, text=True, capture_output=True, timeout=300)
    if (result.returncode == 0) != ok:
        raise AssertionError(f"{args} returned {result.returncode}\n{result.stdout}{result.stderr}")
    return result.stdout + result.stderr


def release_target():
    machine = platform.machine()
    targets = {
        ("linux", "x86_64"): "linux-x86_64",
        ("linux", "aarch64"): "linux-aarch64",
        ("linux", "arm64"): "linux-aarch64",
        ("darwin", "arm64"): "macos-arm64",
        ("win32", "AMD64"): "windows-x86_64",
    }
    if (sys.platform, machine) not in targets:
        raise SystemExit(f"unsupported installer host: {sys.platform} {machine}")
    return targets[sys.platform, machine]


def install(tmp):
    target = release_target()
    stage = tmp / "stage"
    run("sh", "tools/install/stage.sh", stage)
    assert {p.name for p in (stage / "share/mosaic/web").iterdir()} == set(HOST)
    name = f"mosaic-0.2.0-{target}"
    archive = Path(shutil.make_archive(tmp / name, "zip" if WINDOWS else "gztar", stage))
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    (tmp / "SHA256SUMS.txt").write_text(f"{digest}  {archive.name}\n", newline="\n")
    env = dict(os.environ, HOME=str(tmp), USERPROFILE=str(tmp), MOSAIC_RELEASE_URL=tmp.as_uri())
    if WINDOWS:
        installer = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tools/install/install.ps1"]
        cli = tmp / ".mosaic/current/bin/mosaic.exe"
        # The second installation has to replace the first one.
        run(*installer, env=env)
    else:
        installer = ["sh", "tools/install/install.sh"]
        cli = tmp / ".mosaic/bin/mosaic"
    run(*installer, env=env)
    installed = cli.resolve(strict=True)
    archive.write_bytes(b"corrupt")
    run(*installer, env=env, ok=False)
    assert cli.resolve(strict=True) == installed
    return cli


def test_server(cli, project, env):
    with subprocess.Popen([cli, "run", "web", "--port", "0"], cwd=project, env=env,
                          stdout=subprocess.PIPE, text=True) as server:
        # Pipes have no select on Windows. Killing the server ends a readline that waits too long.
        deadline = threading.Timer(180, server.kill)
        deadline.start()
        try:
            while True:
                line = server.stdout.readline()
                assert line, "web server exited"
                address = re.search(r"http://127\.0\.0\.1:[0-9]+/", line)
                if address:
                    deadline.cancel()
                    break
            url = address.group()
            for item in ("", "app.mosaic", "app.js", *HOST, "mosaic_web.wasm?v=1"):
                with urllib.request.urlopen(url + item, timeout=10) as response:
                    assert response.headers["Cache-Control"] == "no-cache"
                    data = response.read()
                    if item in HOST:
                        assert data == (ROOT / "web" / item).read_bytes()
                    if item.startswith("mosaic_web.wasm"):
                        assert response.headers["Content-Type"] == "application/wasm"
                        assert data[:4] == b"\x00asm"
                    if item == "app.mosaic":
                        assert data == (project / item).read_bytes()
            try:
                urllib.request.urlopen(url + "private.js", timeout=10)
            except urllib.error.HTTPError as error:
                assert error.code == 404
            else:
                raise AssertionError("served a file outside the bundle")
        finally:
            deadline.cancel()
            server.terminate()


def test(tmp):
    cli = install(tmp)
    assert "mosaic " in run(cli, "-v")
    assert "--mosaic-path" in run(cli, "init", "--help")
    assert "0.0.28" in run(cli, "doctor")
    assert "fail" in run(cli, "doctor", env=dict(os.environ, PATH="/missing"), ok=False)
    run(cli, "init", tmp / "bad", "--targets", "unknown", ok=False)
    app = tmp / "hello"
    run(cli, "init", app, "--mosaic-path", ROOT, "--targets", "desktop,web,android,ios",
        "--bundle-id", "dev.test.hello")
    run(cli, "init", app, ok=False)
    assert json.loads((app / "mosaic.json").read_text())["bundle_id"] == "dev.test.hello"
    assert (app / "mobile.blood").is_file()
    assert "flake.nix" in run("git", "ls-files", cwd=app)
    assert "ok    flake.nix" in run(cli, "doctor", cwd=app)
    sample = tmp / "sample"
    run(cli, "new", sample, "--no-nix", "--no-git", "--name", "my-app")
    assert not any((sample / file).exists() for file in ("flake.nix", ".git", ".envrc"))
    assert "namespace my_app" in (sample / "view_gen.blood").read_text()
    assert (sample / ".mosaic/packages/mosaic_core/package.blood").exists()

    view = app / "app.mosaic"
    generated = app / "view_gen.blood"
    run(cli, "fmt", "--check", cwd=app)
    original = view.read_text()
    view.write_text(original + "\n\n", newline="\n")
    run(cli, "fmt", "--check", cwd=app, ok=False)
    assert view.read_text() == original + "\n\n"
    run(cli, "fmt", view)
    assert view.read_text() == original
    assert run(cli, "compile", view, "--namespace", "hello") == generated.read_text()
    env = dict(os.environ, BLOOD_DB=str(tmp / "db"), MOSAIC_HEADLESS="1", MOSAIC_MAX_FRAMES="3",
               MOSAIC_DUMP_PPM=str(tmp / "frame.ppm"))
    if sys.platform == "linux":
        env["VK_DRIVER_FILES"] = os.environ["MOSAIC_LVP_ICD"]
    run("blood", "check", cwd=app, env=env)
    view.write_text(original.replace("Hello, hello", "Hello, test"), newline="\n")
    run(cli, "build", "desktop", "-o", "build/hello", cwd=app, env=env)
    assert "Hello, test" in generated.read_text()
    run(app / f"build/hello{EXE}", cwd=app, env=env)
    print(run(sys.executable, "scripts/assert-ppm.py", tmp / "frame.ppm").strip())
    (tmp / "frame.ppm").unlink()
    stamp = generated.stat().st_mtime_ns
    run(cli, "run", cwd=app, env=env)
    assert stamp == generated.stat().st_mtime_ns
    assert (tmp / "frame.ppm").exists()
    test_server(cli, app, env)
    print("Mosaic CLI installation, scaffolding, view generation, native rendering and web serving passed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        test(Path(directory))
