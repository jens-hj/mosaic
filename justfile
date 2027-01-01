set shell := ["bash", "-euo", "pipefail", "-c"]

# Python on Windows otherwise reads and prints the legacy code page.
export PYTHONUTF8 := "1"

c_packages := "packages/mosaic_text packages/mosaic_render_wgpu packages/mosaic_platform packages/mosaic_hot"

# Full deterministic gate. Keep the timing-sensitive Xvfb scenarios separate.
gate: check check-generated test test-asan test-ubsan build test-cli test-headless test-mobile test-web

# Native Darwin gate. The SDL mobile callback harness uses Linux shared libraries.
gate-macos: check check-generated test test-asan test-ubsan build test-headless test-cli

# Native Windows gate on the software adapter of Direct3D, in Git Bash after scripts/windows-deps.ps1
gate-windows: check check-generated test build test-headless test-cli

# Run uncached workspace tests, using llvmpipe on Linux and WARP on Windows
test:
    scripts/test-blood.sh

test-asan:
    scripts/test-blood.sh --asan {{c_packages}}

test-ubsan:
    scripts/test-blood.sh --ubsan {{c_packages}}

# Typecheck, lint, and verify the WGSL shader sync and the documented facts
check:
    python3 scripts/sync-shaders.py --check
    python3 scripts/check-docs.py
    blood check --all-errors
    # Blood returns success for advice, so require a clean summary as well.
    blood --format=compact lint 2>&1 | awk '{ print } /^ok: 0 lint findings$/ { clean=1 } END { if (!clean) exit 1 }'

# Capture the last frame of a package or executable without a display server
[positional-arguments]
render-headless app out_png frames="5" *args:
    python3 scripts/render-headless.py "$@"

# Run the dynamic refracting glass showcase
run-liquid-glass *ARGS:
    blood run liquid_glass.main -- {{ARGS}}

# Run the dynamic refracting glass Optics Playground demo
run *ARGS:
    blood run glass_demo.main -- {{ARGS}}

# Run the 100,000-message VirtualList Chat demo
run-chat *ARGS:
    blood run chat_demo.main -- {{ARGS}}

# Run the full built-in Component Gallery demo
run-components *ARGS:
    blood run components_demo.main -- {{ARGS}}

# Run the live CommonMark/GFM Markdown viewer demo
run-markdown *ARGS:
    blood run markdown_demo.main -- {{ARGS}}

# Run the live A2UI streaming agent UI demo
run-a2ui *ARGS:
    blood run a2ui_demo.main -- {{ARGS}}

# Run the live auto-reloading .mosaic DSL previewer
preview *ARGS:
    blood run mosaic_preview.main -- {{ARGS}}

# Run the landing page in a native window
run-landing *ARGS:
    blood run landing_app.main -- {{ARGS}}

# Run the flagship Relay Cloud Operations Dashboard (.mosaic)
run-dashboard *ARGS:
    blood run dashboard_app.main -- {{ARGS}}

# Run the Vesper dynamic refracting glass Music Player (.mosaic)
run-music *ARGS:
    blood run music_app.main -- {{ARGS}}

# Run the Mosaic Settings Preferences App (.mosaic)
run-settings *ARGS:
    blood run settings_app.main -- {{ARGS}}

# Run the Postbox 3-Pane Mail Client (.mosaic)
run-mail *ARGS:
    blood run mail_app.main -- {{ARGS}}

# Run the Nocturne Code Editor IDE (.mosaic)
run-editor *ARGS:
    blood run text_editor_app.main -- {{ARGS}}

_generate:
    mkdir -p build/gen
    blood build mosaic_compile.main -o build/mosaic_compile
    while read -r app view; do \
        ./build/mosaic_compile --namespace "$app" "examples/$app/$view" -o "build/gen/$app.blood"; \
    done < scripts/views.txt

# Explicitly update tracked Blood sources after editing a view
compile-mosaic: _generate
    while read -r app _; do cp "build/gen/$app.blood" "examples/$app/view_gen.blood"; done < scripts/views.txt

# Verify regeneration without modifying tracked sources
check-generated: _generate
    diff -u <(printf '%s\n' examples/*/view_gen.blood | sort) <(awk '{ print "examples/" $1 "/view_gen.blood" }' scripts/views.txt | sort)
    while read -r app _; do diff -u "examples/$app/view_gen.blood" "build/gen/$app.blood"; done < scripts/views.txt

# Run the platform conformance app or its in-app checks
run-probe *ARGS:
    blood run platform_probe.main -- {{ARGS}}

# Run the `.mosaic`-authored Reactive Counter example
run-counter *ARGS:
    blood run counter_mosaic.main -- {{ARGS}}

# Run the `.mosaic`-authored dynamic refracting glass Studio example
run-glass-mosaic *ARGS:
    blood run glass_mosaic.main -- {{ARGS}}

# Build all native programs, including the three command line tools
build: check-generated
    blood build landing_app.main -o build/landing_app
    blood build platform_probe.main -o build/platform_probe
    blood build glass_demo.main -o build/glass_demo
    blood build liquid_glass.main -o build/liquid_glass
    blood build chat_demo.main -o build/chat_demo
    blood build components_demo.main -o build/components_demo
    blood build markdown_demo.main -o build/markdown_demo
    blood build a2ui_demo.main -o build/a2ui_demo
    while read -r app _; do [[ ! -f "examples/$app/main.blood" ]] || blood build "$app.main" -o "build/$app"; done < scripts/views.txt
    blood build mosaic_preview.main -o build/mosaic_preview
    blood build mosaic_cli.main -o build/mosaic

# Exercise the packaged CLI and a standalone downstream project
test-cli: build
    python3 tools/mosaic_cli/integration.py

# Build WebAssembly (`wasm32-unknown-unknown`) module for browser host
build-wasm:
    mkdir -p build
    BLOOD_CC="${MOSAIC_WASM_CC:-clang}" blood build packages/mosaic_web --target wasm32-unknown-unknown --emit cdylib -o build/mosaic_web.wasm

# Compile the landing application and stage a standalone static site
build-site:
    mkdir -p build
    BLOOD_CC="${MOSAIC_WASM_CC:-clang}" blood build examples/landing_web --target wasm32-unknown-unknown --emit cdylib -o build/landing.wasm
    rm -rf build/site
    mkdir -p build/site/{fonts,web}
    cp site/{index.html,style.css,boot.js,favicon.svg} tools/install/install.sh build/landing.wasm build/site/
    cp site/fonts/{*.woff2,LICENSES.txt} build/site/fonts/
    cp web/mosaic_{host,aria,stream,text,paint,renderer,gpu_contract,web,webgl}.js build/site/web/

# Run the host tests against this build and reject skipped tests
test-web: build-wasm build-site
    MOSAIC_WASM="$PWD/build/mosaic_web.wasm" node --test --test-reporter=tap web/*.test.mjs web/*.test.js examples/landing_web/site.test.mjs scripts/perf/*.test.mjs | \
        awk '{ print } /^# pass [1-9][0-9]*$/ { passed=1 } /^# skipped 0$/ { complete=1 } END { if (!passed || !complete) exit 1 }'

    node scripts/perf/ratchet.mjs --check

# Click, type and look at pixels in Chromium, Firefox and WebKit, without a GPU. Run in nix develop .#browser
[positional-arguments]
test-browser *args: build-wasm build-site
    command -v playwright > /dev/null || { echo "Run nix develop .#browser -c just test-browser"; exit 1; }
    if [[ $(uname -s) == Linux ]]; then \
        env -u DISPLAY -u WAYLAND_DISPLAY LIBGL_DRIVERS_PATH="$MOSAIC_MESA/lib/dri" xvfb-run -a playwright test -c web/browser "$@"; \
    else \
        playwright test -c web/browser "$@"; \
    fi

# Catch display probes from implicit Vulkan layers as well as native window creation
test-headless: build
    python3 scripts/test-headless.py

_examples:
    mkdir -p build
    for path in examples/*/main.blood; do app=$(basename "$(dirname "$path")"); blood build "$app.main" -o "build/$app"; done

# Native X11 and AT-SPI smoke tests on llvmpipe. They depend on timing, so run them one at a time.
[linux]
smoke-window: _examples
    blood build mosaic_preview.main -o build/mosaic_preview
    scripts/window-smoke.sh
    python3 tools/mosaic_compile/window_smoke.py build
    python3 tools/mosaic_preview/smoke.py build/mosaic_preview
    python3 packages/mosaic_runtime/test_atspi.py build/counter_mosaic --probe build/platform_probe
    scripts/validate-examples.sh

# Exercise Cocoa through the system Accessibility and Screen Recording APIs.
[macos]
smoke-window: _examples
    blood build mosaic_preview.main -o build/mosaic_preview
    # Use Xcode's Swift standard library and matching SDK, outside the Nix compiler environment.
    env -i HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" PATH=/usr/bin:/bin:/usr/sbin:/sbin /usr/bin/xcrun --sdk macosx swiftc scripts/platform/macos.swift -o build/macos-driver
    "$BLOOD_CC" -Wall -Werror -UNDEBUG -Ipackages/mosaic_text/c scripts/platform/coretext.c packages/mosaic_text/c/{font_lookup,mosaic_text,paragraph}.c -framework CoreText -framework CoreFoundation -lharfbuzz -lfreetype -lfribidi -lunibreak -o build/coretext
    build/coretext
    python3 -u scripts/platform/scenarios.py macos build --shots build/macos-shots

# Drive Win32 windows with SendInput, desktop captures and UI Automation. Takes over the desktop and its scale.
[windows]
smoke-window: _examples
    blood build mosaic_preview.main -o build/mosaic_preview
    python3 -u scripts/platform/scenarios.py windows-desktop build --shots build/windows-shots

# Frames, keys, resizes and Vulkan validation on a private headless Sway with llvmpipe
smoke-wayland: _examples
    python3 scripts/platform/scenarios.py wayland build

# Show what Linux can about the other targets. Compiling proves neither linking nor running.
check-portability:
    scripts/check-portability.sh

# Drive the mobile callbacks through a real Blood shared library on llvmpipe
test-mobile:
    python3 scripts/test-mobile-packaging.py
    mkdir -p build
    blood build examples/counter_mosaic --emit cdylib --emit-header build/mobile.h -o build/libmosaic.so
    "$BLOOD_CC" -Wall -Werror -DSDL_MAIN_NOIMPL -include build/mobile.h scripts/test-mobile.c packages/mosaic_platform/c/mosaic_mobile_entry.c -Lbuild -lmosaic -lSDL3 -o build/test-mobile
    MOSAIC_HEADLESS=1 MOSAIC_MAX_FRAMES=2 VK_DRIVER_FILES="$MOSAIC_LVP_ICD" LD_LIBRARY_PATH="$PWD/build:$LD_LIBRARY_PATH" build/test-mobile

# Build the arm64-v8a debug APK. Pass --run to install via adb
[positional-arguments]
build-android *args:
    python3 scripts/build-mobile.py android "$@"

# Build the unsigned arm64 iPhoneOS .app and .ipa
[positional-arguments]
build-ios *args:
    python3 scripts/build-mobile.py ios "$@"

# Build an arm64 Simulator .app. Pass --run to install via simctl
[positional-arguments]
build-ios-sim *args:
    python3 scripts/build-mobile.py ios-sim "$@"

# Self-test, screen content and crash reports of the probe on a new iPhone Simulator, deleted afterwards
smoke-ios out="build/ios-probe":
    python3 scripts/build-mobile.py ios-sim --app platform_probe
    python3 scripts/platform/ios.py build/ios-sim/Payload/Mosaic.app "{{out}}"

# Measure an exported commit with the frozen workload inventory
[positional-arguments]
perf-trace *args:
    node scripts/perf/trace.mjs "$@"

[positional-arguments]
perf-oracle *args:
    node scripts/perf/oracle.mjs "$@"

[positional-arguments]
perf-compare *args:
    node scripts/perf/compare.mjs "$@"

[positional-arguments]
perf-ratchet *args:
    if [[ "${1:-}" != --audit ]]; then just build-site; fi
    node scripts/perf/ratchet.mjs "$@"
