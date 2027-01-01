"""Check the iOS package layout on Linux without building or running an iOS executable."""
from pathlib import Path
import plistlib
import runpy
import tempfile
import zipfile

mobile = runpy.run_path(str(Path(__file__).with_name("build-mobile.py")))
devices = {
    "com.apple.CoreSimulator.SimRuntime.watchOS-26-0": [{"state": "Booted", "udid": "watch"}],
    "com.apple.CoreSimulator.SimRuntime.iOS-16-4": [{"state": "Booted", "udid": "old"}],
    "com.apple.CoreSimulator.SimRuntime.iOS-17-4": [{"state": "Shutdown", "udid": "phone"}],
}
assert mobile["simulator_id"](devices) == "phone"
devices["com.apple.CoreSimulator.SimRuntime.iOS-26-0"] = [{"state": "Booted", "udid": "tablet"}]
assert mobile["simulator_id"](devices) == "tablet"

for simulator in (True, False):
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp)
        executable = out / "fixture"
        executable.write_bytes(b"fixture")
        executable.chmod(0o755)
        (out / "AccessKit-LICENSE.txt").write_text("AccessKit")
        bundle = mobile["ios_bundle"]("counter_mosaic", out, executable, simulator, out)
        info = plistlib.loads((bundle / "Info.plist").read_bytes())
        assert info["MinimumOSVersion"] == mobile["IOS_MIN"]
        assert info["CADisableMinimumFrameDurationOnPhone"] is True
        assert info["CFBundleIdentifier"] == mobile["BUNDLE"]
        assert (bundle / info["CFBundleExecutable"]).read_bytes() == executable.read_bytes()
        ipa = out / "counter_mosaic.ipa"
        if simulator:
            assert not ipa.exists()
        else:
            with zipfile.ZipFile(ipa) as z:
                assert z.testzip() is None
                assert (z.getinfo("Payload/Mosaic.app/Mosaic").external_attr >> 16) & 0o111
                assert plistlib.loads(z.read("Payload/Mosaic.app/Info.plist")) == info
                assert z.read("Payload/Mosaic.app/DejaVuSans-LICENSE.txt")
                assert z.read("Payload/Mosaic.app/AccessKit-LICENSE.txt") == b"AccessKit"
