"""R-A11Y-02. Run in nix develop with the path to a built counter_mosaic.main."""

import ast
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


def output(*args):
    return subprocess.check_output(args, text=True, timeout=5).strip()


def bus(address, node, method, *args):
    return output("gdbus", "call", *address, "--dest", node[0], "--object-path",
                  node[1], "--method", method, *args)


def probe(app):
    session = ["--session"]
    launcher = ("org.a11y.Bus", "/org/a11y/bus")
    address, = ast.literal_eval(bus(session, launcher, "org.a11y.Bus.GetAddress"))
    atspi = ["--address", address]
    registry = ("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root")
    accessible = "org.a11y.atspi.Accessible"
    props = "org.freedesktop.DBus.Properties"
    bus(session, launcher, props + ".Set", "org.a11y.Status", "IsEnabled", "<true>")

    def snapshot():
        pending = [registry]
        names = {}
        while pending:
            node = pending.pop()
            name = bus(atspi, node, props + ".Get", accessible, "Name")
            names[name] = node
            children = bus(atspi, node, accessible + ".GetChildren")
            if "[]" not in children:
                pending.extend(ast.literal_eval(children.replace("objectpath ", ""))[0])
        return names

    def wait_for(name):
        end = time.monotonic() + 10
        while time.monotonic() < end:
            assert app.poll() is None, f"counter exited with {app.returncode}"
            names = snapshot()
            if key := names.get(f"(<'{name}'>,)"):
                return key
            time.sleep(0.1)
        raise AssertionError(f"missing {name!r} in AT-SPI tree {names}")

    button = wait_for("+1")
    role = bus(atspi, button, accessible + ".GetRole")
    assert role == "(uint32 43,)", role  # ATSPI_ROLE_BUTTON
    bounds, = ast.literal_eval(bus(atspi, button, "org.a11y.atspi.Component.GetExtents", "1"))
    assert bounds[2] > 0 and bounds[3] > 0, bounds
    wait_for("Doubled: 0")
    result = bus(atspi, button, "org.a11y.atspi.Action.DoAction", "0")
    assert result == "(true,)", result
    wait_for("Doubled: 2")
    print(f"R-A11Y-02 passed. AT-SPI +1 button {bounds} DoAction(0) changed Doubled from 0 to 2.")

    # Reconnect after the delta. Activation must recover the full current tree.
    bus(session, launcher, props + ".Set", "org.a11y.Status", "IsEnabled", "<false>")
    end = time.monotonic() + 5
    while "[]" not in bus(atspi, registry, accessible + ".GetChildren"):
        if time.monotonic() > end:
            raise AssertionError("counter remained registered during deactivation")
        time.sleep(0.1)
    bus(session, launcher, props + ".Set", "org.a11y.Status", "IsEnabled", "<true>")
    wait_for("Doubled: 2")
    reset = wait_for("Reset")
    assert bus(atspi, reset, "org.a11y.atspi.Action.DoAction", "0") == "(true,)"
    wait_for("Doubled: 0")
    print("Reactivation restored the changed state and Reset returned Doubled to 0.")


if __name__ == "__main__":
    if len(sys.argv) == 2:
        # Never change the desktop user's accessibility settings.
        with tempfile.TemporaryDirectory() as runtime:
            # Only activate the pinned accessibility services. System portal
            # services can otherwise mount a document store in our runtime dir.
            prefix = output("pkg-config", "--variable=prefix", "atspi-2")
            config = Path(runtime) / "session.conf"
            config.write_text(f"""<busconfig>
                <type>session</type><listen>unix:tmpdir=/tmp</listen><auth>EXTERNAL</auth>
                <servicedir>{prefix}/share/dbus-1/services</servicedir>
                <policy context="default">
                    <allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/>
                </policy>
            </busconfig>""")
            os.environ.update(XDG_RUNTIME_DIR=runtime, SDL_VIDEO_DRIVER="x11",
                              ATSPI_DBUS_IMPLEMENTATION="dbus-daemon", GSETTINGS_BACKEND="memory",
                              VK_DRIVER_FILES=os.environ["MOSAIC_LVP_ICD"])
            os.environ.pop("AT_SPI_BUS_ADDRESS", None)
            # Let the launcher load the private libdbus matching its dbus-daemon.
            os.environ["MOSAIC_TEST_LIBS"] = os.environ.pop("LD_LIBRARY_PATH", "")
            subprocess.run(["dbus-run-session", f"--config-file={config}", "--",
                            "xvfb-run", "-a", sys.executable,
                            __file__, sys.argv[1], "--isolated"], check=True, timeout=45)
    elif len(sys.argv) == 3 and sys.argv[2] == "--isolated":
        os.environ["LD_LIBRARY_PATH"] = os.environ.pop("MOSAIC_TEST_LIBS")
        with subprocess.Popen([sys.argv[1]]) as counter:
            try:
                probe(counter)
                window = output("xdotool", "search", "--all", "--pid", str(counter.pid),
                                "--name", "Counter").splitlines()[0]
                output("xdotool", "key", "--window", window, "Escape")
                assert counter.wait(timeout=5) == 0
            finally:
                if counter.poll() is None:
                    counter.kill()
    else:
        sys.exit(__doc__)
