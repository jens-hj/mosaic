#!/usr/bin/env python3
"""Build a callback-enabled Mosaic package with Blood and the target SDK."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
ENTRY = ROOT / "packages/mosaic_platform/c/mosaic_mobile_entry.c"
DEPS = ROOT / "scripts/mobile-deps.sh"
LICENSE = ROOT / "packages/mosaic_text/c/DejaVuSans-LICENSE.txt"
IOS_MIN = "17.4"  # Blood 0.0.28's ios-arm64 and ios-sim-arm64 triples
BUNDLE = "com.mosaic.app"
ABI = "arm64-v8a"


def run(*args):
    subprocess.run(args, check=True)


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def require(path):
    if not path.exists():
        sys.exit(f"Missing {path}")
    return path


def latest(directory):
    versions = [p for p in directory.glob("*") if re.fullmatch(r"\d+(\.\d+)*", p.name)]
    if not versions:
        sys.exit(f"No installed versions in {directory}")
    return max(versions, key=lambda p: tuple(map(int, p.name.split("."))))


def response_files(platform):
    return [f"@{ROOT}/packages/mosaic_{pkg}/{platform}.rsp" for pkg in ("platform", "text", "render_wgpu")]


def dependencies(platform, out):
    # Reuse only a completed prefix from the same SDK, pins and build instructions.
    key = hashlib.sha256(DEPS.read_bytes() + (ROOT / "flake.lock").read_bytes())
    for name in ("CC", "MOBILE_TARGET", "SDKROOT", "ANDROID_NDK_HOME"):
        key.update(os.environ.get(name, "").encode())
    prefix = out / f"deps-{key.hexdigest()[:16]}"
    if not prefix.exists():
        with tempfile.TemporaryDirectory(dir=out) as tmp:
            stage = Path(tmp) / "prefix"
            subprocess.run([DEPS, platform, stage, tmp], cwd=ROOT, check=True)
            stage.rename(prefix)
    return prefix


def blood_build(project, out, platform, target, prefix, library, release):
    # Blood launches Clang with a filtered environment. Use the same include
    # directories for Blood's C sources and the separately linked SDL host.
    includes = [f"-I{prefix}/include{suffix}" for suffix in ("", "/freetype2", "/fribidi")]
    driver = out / "clang"
    cc = shlex.join([os.environ["CC"], *includes])
    extra = ""
    if platform == "android":
        # Blood's cdylib export list cannot expose SDL_main. Put the SDL
        # entrypoint in libmain.so and link it to these four Blood exports.
        flags = shlex.join([f"-L{prefix}/lib", *response_files(platform), "-Wl,-z,max-page-size=16384"])
        extra = f'case " $* " in *" -shared "*) set -- "$@" {flags} ;; esac\n'
    driver.write_text(f'#!/bin/sh\n{extra}exec {cc} "$@"\n')
    driver.chmod(0o755)
    header = out / "mobile.h"
    kind = "cdylib" if platform == "android" else "staticlib"
    subprocess.run(["blood", "build", os.path.relpath(project), "--release" if release else "--dev",
                    "--target", target, "--emit", kind,
                    "--emit-header", header, "-o", library], check=True, env=dict(os.environ, BLOOD_CC=str(driver)))
    return [os.environ["CC"], f'--target={os.environ["MOBILE_TARGET"]}', *includes,
            "-Wall", "-Werror", "-include", header, ENTRY, f"-L{prefix}/lib"]


def check_android_elf(readelf, library):
    # zipalign checks file offsets inside the APK, not the ELF segments the
    # dynamic loader maps. Check prebuilts as well as both libraries we link.
    headers = output(readelf, "-lW", library)
    alignments = [int(line.split()[-1], 0) for line in headers.splitlines() if line.lstrip().startswith("LOAD ")]
    if not alignments or min(alignments) < 16384:
        sys.exit(f"{library.name} lacks 16 KiB LOAD alignment: {alignments}")


def android(app, out, launch, project, bundle_id, release):
    default = "~/Library/Android/sdk" if sys.platform == "darwin" else "~/Android/Sdk"
    sdk = Path(os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT") or default).expanduser().resolve()
    jar = require(sdk / "platforms/android-35/android.jar")
    tools = latest(sdk / "build-tools")
    override = os.environ.get("ANDROID_NDK_HOME")
    ndk = Path(override).expanduser().resolve() if override else latest(sdk / "ndk")
    host = "darwin-x86_64" if sys.platform == "darwin" else "linux-x86_64"
    bin_dir = ndk / "toolchains/llvm/prebuilt" / host / "bin"
    for tool in ("java", "javac", "keytool"):
        if not shutil.which(tool):
            sys.exit(f"Install a JDK with {tool} on PATH")
    os.environ.update(ANDROID_NDK_HOME=str(ndk), MOBILE_TARGET="aarch64-linux-android28",
                      CC=str(require(bin_dir / "clang")), CXX=str(require(bin_dir / "clang++")))
    prefix = dependencies("android", out)
    package = bundle_id or f"com.mosaic.{app}"
    activity = "org.libsdl.app.SDLActivity"
    apk = out / f"{app}.apk"
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        stage = Path(tmp)
        libs = stage / "lib" / ABI
        libs.mkdir(parents=True)
        for name in ("libSDL3.so", "libwgpu_native.so"):
            shutil.copyfile(prefix / "lib" / name, libs / name)
        cc = blood_build(project, out, "android", "aarch64-linux-android", prefix, libs / "libmosaic.so", release)
        run(*cc, "-fPIC", "-shared", "-Wl,--no-undefined,-soname,libmain.so,-z,max-page-size=16384",
            f"-L{libs}", "-lmosaic", "-lSDL3", "-o", libs / "libmain.so")
        manifest = stage / "AndroidManifest.xml"
        manifest.write_text(f"""<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="{package}" android:versionCode="1" android:versionName="1.0">
    <uses-sdk android:minSdkVersion="28" android:targetSdkVersion="35" />
    <application android:label="Mosaic" android:extractNativeLibs="true"
                 android:theme="@android:style/Theme.Material.NoActionBar">
        <activity android:name="{activity}" android:exported="true" android:launchMode="singleInstance"
                  android:windowSoftInputMode="adjustResize"
                  android:configChanges="orientation|screenLayout|screenSize|smallestScreenSize|density|keyboard|keyboardHidden|navigation|uiMode|locale|layoutDirection|fontScale">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
""")
        unsigned = stage / "unsigned.apk"
        aligned = stage / "aligned.apk"
        run(tools / "aapt2", "link", "-I", jar, "--manifest", manifest, "-o", unsigned)
        # Include Delegate and its anonymous provider/callback classes alongside SDLActivity.
        classes = stage / "classes"
        classes.mkdir()
        run("javac", "--release", "8", "-classpath", jar, "-d", classes, prefix / "Delegate.java")
        run("bash", tools / "d8", "--release", "--min-api", "28", "--lib", jar,
            "--output", stage, prefix / "SDL3.jar", *sorted(classes.rglob("*.class")))
        with zipfile.ZipFile(unsigned, "a", compression=zipfile.ZIP_DEFLATED) as z:
            z.write(stage / "classes.dex", "classes.dex")
            for lib in sorted(libs.glob("*.so")):
                check_android_elf(bin_dir / "llvm-readelf", lib)
                # On the API 35 ps16k x86 image, the translated linker zeros the
                # tail of a 16 KiB guest page. A 4 KiB host page beyond EOF
                # (notably in tiny libmain.so) raises SIGBUS even with p_align=16K.
                with lib.open("r+b") as f:
                    f.truncate((lib.stat().st_size + 16383) // 16384 * 16384)
                z.write(lib, lib.relative_to(stage), compress_type=zipfile.ZIP_STORED)
            # Nix store timestamps predate the ZIP epoch.
            z.writestr("assets/" + LICENSE.name, LICENSE.read_bytes())
            z.writestr("assets/AccessKit-LICENSE.txt", (prefix / "AccessKit-LICENSE.txt").read_bytes())
        run(tools / "zipalign", "-f", "-P", "16", "4", unsigned, aligned)
        data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
        key = data / "mosaic/debug.keystore"
        if not key.exists():
            key.parent.mkdir(parents=True, exist_ok=True)
            run("keytool", "-genkeypair", "-keystore", key, "-storepass", "android", "-keypass", "android",
                "-alias", "androiddebugkey", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
                "-dname", "CN=Android Debug,O=Android,C=US")
        signer = tools / "apksigner"
        run("bash", signer, "sign", "--ks", key, "--ks-pass", "pass:android", "--ks-key-alias",
            "androiddebugkey", "--key-pass", "pass:android", "--out", apk, aligned)
        run("bash", signer, "verify", "--verbose", apk)
        run(tools / "zipalign", "-c", "-P", "16", "4", apk)
    print(f"Debug-signed APK at {apk}")
    if launch:
        adb = require(sdk / "platform-tools/adb")
        run(adb, "install", "-r", apk)
        run(adb, "shell", "am", "start", "-n", f"{package}/{activity}")


def ios(app, out, simulator, launch, project, bundle_id, release):
    if sys.platform != "darwin":
        sys.exit("iOS requires macOS and full Xcode with the iPhoneOS SDK")
    developer = Path(os.environ.get("DEVELOPER_DIR", ""))
    if not (developer / "Platforms/iPhoneOS.platform").exists():
        os.environ["DEVELOPER_DIR"] = "/Applications/Xcode.app/Contents/Developer"
    sdk = "iphonesimulator" if simulator else "iphoneos"
    xcrun = ["/usr/bin/xcrun", "--sdk", sdk]
    sdkroot = output(*xcrun, "--show-sdk-path")
    triple = f"arm64-apple-ios{IOS_MIN}" + ("-simulator" if simulator else "")
    os.environ.update(SDKROOT=sdkroot, IPHONEOS_DEPLOYMENT_TARGET=IOS_MIN, MOBILE_TARGET=triple,
                      CC=output(*xcrun, "--find", "clang"), CXX=output(*xcrun, "--find", "clang++"))
    os.environ["BLOOD_IOS_SIMULATOR_SDK" if simulator else "BLOOD_IOS_SDK"] = sdkroot
    prefix = dependencies(sdk, out)
    archive = out / "libmosaic.a"
    cc = blood_build(project, out, "ios", "ios-sim-arm64" if simulator else "ios-arm64", prefix, archive, release)
    executable = out / "Mosaic"
    run(*cc, "-isysroot", sdkroot, "-fobjc-arc", ENTRY.with_name("mosaic_platform_a11y_ios.m"),
        archive, *response_files("ios"), "-o", executable)
    bundle = ios_bundle(app, out, executable, simulator, prefix, bundle_id)
    if launch:
        simctl = ["/usr/bin/xcrun", "simctl"]
        device = os.environ.get("SIMULATOR_UDID")
        if not device:
            listing = json.loads(output(*simctl, "list", "devices", "available", "--json"))
            device = simulator_id(listing["devices"])
        run(*simctl, "bootstatus", device, "-b")
        run(*simctl, "install", device, bundle)
        run(*simctl, "launch", device, bundle_id or BUNDLE)


def simulator_id(devices):
    minimum = tuple(map(int, IOS_MIN.split(".")))
    candidates = []
    for runtime, entries in devices.items():
        version = re.search(r"\.iOS-(\d+)-(\d+)", runtime)
        if version and tuple(map(int, version.groups())) >= minimum:
            candidates.extend(entries)
    if not candidates:
        sys.exit(f"No available iOS {IOS_MIN} or newer Simulator")
    return next((d for d in candidates if d["state"] == "Booted"), candidates[0])["udid"]


def ios_bundle(app, out, executable, simulator, prefix, bundle_id=None):
    bundle = out / "Payload/Mosaic.app"
    bundle.mkdir(parents=True, exist_ok=True)
    shutil.copy2(executable, bundle / "Mosaic")
    shutil.copyfile(LICENSE, bundle / LICENSE.name)
    shutil.copyfile(prefix / "AccessKit-LICENSE.txt", bundle / "AccessKit-LICENSE.txt")
    info = dict(CFBundleExecutable="Mosaic", CFBundleIdentifier=bundle_id or BUNDLE, CFBundleName="Mosaic",
                CFBundlePackageType="APPL", CFBundleVersion="1", CFBundleShortVersionString="1.0",
                LSRequiresIPhoneOS=True, MinimumOSVersion=IOS_MIN, UIDeviceFamily=[1, 2],
                UIRequiredDeviceCapabilities=["arm64"], UILaunchScreen={},
                CADisableMinimumFrameDurationOnPhone=True,
                UISupportedInterfaceOrientations=["UIInterfaceOrientation" + name for name in
                                                  ("Portrait", "LandscapeLeft", "LandscapeRight")])
    (bundle / "Info.plist").write_bytes(plistlib.dumps(info))
    print(f"App bundle at {bundle}")
    if not simulator:
        ipa = out / f"{app}.ipa"
        with zipfile.ZipFile(ipa, "w", compression=zipfile.ZIP_DEFLATED) as z:
            for file in (bundle / "Mosaic", bundle / "Info.plist", bundle / LICENSE.name, bundle / "AccessKit-LICENSE.txt"):
                z.write(file, file.relative_to(out))
        print(f"Unsigned device IPA at {ipa}")
    return bundle


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=["android", "ios", "ios-sim"])
    parser.add_argument("--app", default="counter_mosaic", help="example with the mosaic_mobile_* exports")
    parser.add_argument("--run", action="store_true", help="install and launch with adb or simctl")
    parser.add_argument("--project", type=Path, help="Blood package in the current workspace")
    parser.add_argument("--bundle-id")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--release", action=argparse.BooleanOptionalAction, default=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[a-z][a-z0-9_]*", args.app):
        parser.error("expected a Blood example name")
    if args.bundle_id and not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9]*(?:[.][a-zA-Z][a-zA-Z0-9]*)+", args.bundle_id):
        parser.error("invalid bundle ID")
    project = args.project.resolve() if args.project else ROOT / "examples" / args.app
    require(project / "package.blood")
    if args.run and args.target == "ios":
        parser.error("use ios-sim --run for the Simulator")
    out = args.output.resolve() if args.output else ROOT / "build" / args.target
    if not args.project:
        os.chdir(ROOT)
    out.mkdir(parents=True, exist_ok=True)
    for name in ("CPATH", "LIBRARY_PATH", "LD_LIBRARY_PATH", "COMPILER_PATH", "NIX_CFLAGS_COMPILE",
                 "NIX_LDFLAGS", "PKG_CONFIG_PATH", "CFLAGS", "LDFLAGS", "SDKROOT", "MACOSX_DEPLOYMENT_TARGET"):
        os.environ.pop(name, None)
    if args.target == "android":
        android(args.app, out, args.run, project, args.bundle_id, args.release)
    else:
        ios(args.app, out, args.target == "ios-sim", args.run, project, args.bundle_id, args.release)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
