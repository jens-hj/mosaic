# Mosaic (Blood)

**Mosaic** is a GPU-accelerated, reactive GUI framework written in [Blood](https://github.com/anomalyco/blood) `v0.0.25`. It draws with `wgpu-native` `v29.0.1.1`, opens windows with SDL3, shapes text with HarfBuzz and FreeType, and speaks to screen readers through AccessKit. A WebAssembly build runs in the browser.

It is a port of Rust Mosaic and is developed and tested on Linux x86_64. See [Platform support](#platform-support) for what has been shown to work elsewhere.

## Quick start

With Git and Nix flakes enabled, create and run an app without cloning this repository. For a private repository, Nix needs GitHub read access for both the command and the generated flake.

```sh
nix run github:jens-hj/mosaic -- init hello && cd hello && nix develop -c mosaic run
```

If you use Git over SSH for private access, use the same URL for the CLI and the new project.

```sh
repo=ssh://git@github.com/jens-hj/mosaic.git
nix run "git+$repo" -- init hello --mosaic-url "$repo"
```

For a persistent command, run `nix profile install github:jens-hj/mosaic`. Each generated project also has its own `flake.nix` and `.envrc`. Run `nix develop` there or use direnv. The shell supplies Blood, Clang, LLD, the native libraries and all three tools.

```sh
mosaic doctor
mosaic preview                         # reload app.mosaic as you edit
mosaic fmt --check
mosaic compile app.mosaic --namespace hello -o view_gen.blood
mosaic build desktop --release -o build/hello
mosaic run web --port 8080             # http://127.0.0.1:8080/
mosaic build web                       # build/web/hello/
```

`mosaic init` (alias `new`) takes an empty directory or defaults to the current one. Choose a package name with `--name`, a reverse DNS ID with `--bundle-id` and platforms with `--targets desktop,web,android,ios`. Desktop and web are the defaults. Selecting mobile also generates the SDL callbacks. See [Mobile builds](#mobile-builds) for SDK requirements. Use `--no-git` to skip Git initialization and staging, or `--no-nix` to skip the flake and direnv files.

Build and run refresh `view_gen.blood` from `app.mosaic` when the generated code changes. Edit `main.blood` for native event handling and `app.js` for browser handlers. The browser runs the view through Mosaic's WASM evaluator. Native-only examples require a desktop build. From this workspace, try `nix run . -- build web counter_mosaic` or `nix run . -- run desktop music_app`.

Blood requires local workspace members for path dependencies, and fetched packages cannot reference external Nix headers. The CLI copies its bundled sources into the ignored `.mosaic/packages` directory and restores them on the next build or run if missing. Use `--mosaic-path /absolute/path/to/checkout` to take an offline snapshot of a checkout. For a fork or release, specify `--mosaic-url https://github.com/owner/repository.git` or `--mosaic-ref REF` to fetch its packages and set the flake input. The default upstream is `https://github.com/jens-hj/mosaic.git` on `main`.

### Install without Nix

Once a tagged release is published, the installer downloads its Linux x86_64 or macOS arm64 archive, verifies SHA-256 and installs the tools under `~/.mosaic/bin`. Choose one installer command below.

```sh
# For private access with an authenticated GitHub CLI
gh api repos/jens-hj/mosaic/contents/tools/install/install.sh -H "Accept: application/vnd.github.raw+json" | sh

# For public access
curl -fsSL https://raw.githubusercontent.com/jens-hj/mosaic/main/tools/install/install.sh | sh
export PATH="$HOME/.mosaic/bin:$HOME/.blood/bin:$PATH"
mosaic doctor
mosaic init hello --no-nix
```

Install [Blood 0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25), Clang and LLD separately. Native builds and preview need SDL3, wgpu-native, AccessKit C, HarfBuzz, FreeType, FriBidi, libunibreak and (on Linux) Fontconfig and Vulkan. Make their libraries available to the system loader. For nonstandard headers or libraries, point `BLOOD_CC` at a Clang wrapper with the appropriate include and link flags. The release workflow is in `.github/workflows/release.yml`.

## Packages

The workspace has 32 members: 13 packages, 3 tools and 16 examples.

### Pure Blood

These have no C code and are tested without a window.

- **`packages/mosaic_core`**: geometry, linear RGBA and Oklab color, themes, the reactive graph (`State`, `Derived`, `Effect`, `Scope`, `batch`, `flush`), easing, springs, transitions and the router.
- **`packages/mosaic_layout`**: an incremental `LayoutTree` with rows, columns, stacks and grids, CSS-style flex sizing, wrapping, safe areas and anchored overlays.
- **`packages/mosaic_render`**: the scene that every back end draws: boxes, paths, gradients, shadows, text runs, images, layers, masks, clips and Liquid Glass backdrops, plus an SVG icon parser.
- **`packages/mosaic_widgets`**: the retained `UiTree` with styling, focus, transitions and event dispatch. Its widgets include sliders, toggles, text inputs, a code editor with find and replace, selects, popovers, modals, tabs, split panes, reorderable lists and a `VirtualList` for 100,000 rows.
- **`packages/mosaic_markdown`**: a CommonMark and GFM parser with syntax highlighting, and a `UiTree` builder.
- **`packages/mosaic_a2ui`**: a host for Google's A2UI streaming protocol with a JSON Pointer data model.
- **`packages/mosaic_syntax`**: the `.mosaic` language: parser, formatter, validator with suggestions, Blood code generator (`codegen_blood`) and evaluator (`eval_view`). One attribute table drives them all.
- **`packages/mosaic_web`**: the WebAssembly host. See [Web](#web).

### Native

Each has a small C seam behind a Mosaic-owned header.

- **`packages/mosaic_platform`**: windows, input, IME, clipboard, cursors and themes over SDL3, and the AccessKit adapter.
- **`packages/mosaic_text`**: shaping, bidirectional text, line breaking, font fallback and glyph rasterization with HarfBuzz, FreeType, FriBidi and libunibreak. Font lookup uses Fontconfig on Linux, CoreText on Apple, system font files on Android and Windows, and an embedded DejaVu Sans fallback.
- **`packages/mosaic_render_wgpu`**: the GPU renderer. See [Shaders](#shaders).
- **`packages/mosaic_hot`**: file watching and hot reload. See [Hot reload](#hot-reload).
- **`packages/mosaic_runtime`**: `AppConfig` and `Runtime`, which connect a window, the renderer, text and a `UiTree`. The event loop sleeps while nothing changes. `Ctrl+Shift+I` or `F12` opens the inspector, and `Ctrl+Shift+P` shows frame timings.

### Tools

- **`tools/mosaic_cli`** provides `mosaic` for scaffolding, preview, formatting, diagnostics and builds. The release installer lives in `tools/install/install.sh`.

- **`tools/mosaic_compile`**: formats `.mosaic` files and generates Blood code from them.
- **`tools/mosaic_preview`**: shows a `.mosaic` file and reloads it when it changes. A file with errors keeps the last good view and shows the first problem.

### Examples

- **`examples/liquid_glass`**: a mirror of Rust Mosaic's Liquid Glass showcase.
- **`examples/glass_demo`**: controls for the optics of one glass lens.
- **`examples/components_demo`**: a gallery of the built-in widgets.
- **`examples/chat_demo`**: a chat with 100,000 messages in a `VirtualList`.
- **`examples/markdown_demo`**: a Markdown viewer.
- **`examples/a2ui_demo`**: a scripted A2UI stream with working actions.
- **`examples/counter_mosaic`** and **`examples/glass_mosaic`**: small apps with a view in `.mosaic`.
- **`examples/dashboard_app`**, **`examples/mail_app`**, **`examples/music_app`**, **`examples/settings_app`** and **`examples/text_editor_app`**: larger apps with a shell in `.mosaic`.
- **`examples/landing_ui`**: the shared landing page without FFI.
- **`examples/landing_app`** runs it in a native window with `just run-landing`. Run from the workspace root to load the same fonts as the site.
- **`examples/landing_web`** compiles it to WebAssembly. Run `just build-site` and serve `build/site/` over HTTP. Append `?backend=webgpu`, `?backend=webgl2` or `?backend=canvas` to select a renderer.

The examples show user interfaces, not finished products, and all their data is built in:

- **`text_editor_app` does not touch your files.** Save keeps the text in memory only, and closing the app loses it.
- **`music_app` makes no sound.** Playback is simulated by a clock that moves the progress bar.

## Platform support

- **Tested** means that the tests and programs ran there.
- **Builds** means that all desktop programs build there.
- **Compiles only** means that the indicated sources produced objects on Linux. The application has yet to link or run.
- **APK built** covers only the counter example. Device behavior remains untested.

| Target | Level | Evidence |
| --- | --- | --- |
| Linux x86_64 | Tested | `just gate` and `just smoke-window` on llvmpipe. The five larger apps also ran on a Radeon RX 9070 XT without Vulkan validation messages. |
| Linux aarch64 | Compiles only | The development shell evaluates too. |
| macOS arm64 | Builds | [CI built all desktop programs with native CoreText lookup](https://github.com/jens-hj/mosaic/actions/runs/52651192872). No runtime test yet. |
| Windows x86_64 | Compiles only | This includes the hot-reload shim. There is no development shell, and no accessibility adapter. |
| Web | Tested in Node | See [Web](#web). |
| Android arm64 | APK built | Cross-linked the counter with the Android NDK, verified the APK signature and alignment, and checked the SDLActivity DEX and native exports. No device or emulator run yet. |
| iOS arm64 | Compiles only | Blood and Clang produced arm64 iOS 17.4 Mach-O objects with substitute Darwin headers. The app layout was tested with a fixture. The Xcode link and Simulator and device runs remain unverified. |

`just check-portability` repeats the compile and evaluation checks. It uses Zig’s Darwin and musl headers for iOS and Android respectively. It skips CoreText when Apple framework headers are absent. The Android APK build uses the actual NDK separately.

### Mobile builds

The mobile recipes use `examples/counter_mosaic/mobile.blood`. The desktop runner stays in `examples/counter_mosaic/main.blood`. SDL owns the application loop. The mobile hook keeps the runtime and generated view between callbacks, forwards input through `Runtime.handle_host_event`, and skips presentation while suspended. `just test-mobile` exercises this boundary on Linux with a headless window and llvmpipe.

**Android** needs a JDK, Android SDK Platform 35, Build Tools 35 and an arm64-capable NDK (tested with r27d on Linux x86_64). Set `ANDROID_HOME` to the SDK root. Set `ANDROID_NDK_HOME` for a standalone NDK, or install it under `$ANDROID_HOME/ndk`.

```sh
nix develop -c just build-android
nix develop -c just build-android --run   # also install and launch with adb
```

The Gradle-free build produces `build/android/counter_mosaic.apk` for arm64-v8a, minimum API 28 and target API 35. D8 converts the SDLActivity classes from the matching SDL3 AAR into DEX bytecode. `libmain.so` exports SDL’s entrypoint and calls the Blood exports in `libmosaic.so`. SDL3 and wgpu-native ship alongside them. The debug signing key persists under `$XDG_DATA_HOME/mosaic` or `~/.local/share/mosaic`.

**iOS** needs an Apple Silicon Mac with full Xcode. The minimum deployment target matches Blood’s iOS 17.4 slices.

```sh
nix develop -c just build-ios
nix develop -c just build-ios-sim
nix develop -c just build-ios-sim --run   # boot if necessary, install and launch
```

The device recipe links a Blood static library and packages `build/ios/Payload/Mosaic.app` as `build/ios/counter_mosaic.ipa`. Sign the unsigned IPA before device installation. The Simulator recipe targets a separate arm64 slice under `build/ios-sim`. The launcher prefers a running iOS Simulator. Set `SIMULATOR_UDID` to target a particular one.

The first build fetches pinned mobile dependencies and compiles the text stack. Later builds reuse a per-target prefix under `build/`. To add another example, implement the four `mosaic_mobile_*` exports, declare them in its manifest and pass `--app NAME`. The stored runtime can retain reactive state and scopes. Function pointers for derived computations and effects cannot cross this callback boundary.

### Accessibility

`mosaic_platform` publishes the widget tree through AccessKit `0.24.0`.

- **Linux x86_64:** tested live over AT-SPI. `packages/mosaic_runtime/test_atspi.py` finds a button by name, presses it and reads the changed text. It runs in `just smoke-window`.
- **macOS arm64:** the adapter compiles, but has never run.
- **Windows, iOS, Android and the web:** there is no adapter.

## Shaders

`packages/mosaic_render_wgpu/shaders` holds 16 WGSL shaders. `scripts/sync-shaders.py` embeds them in Blood, and the gate checks that the copy is current.

They started from Rust Mosaic's shaders and 14 share a name with one of them, but the contents have diverged. Only `sampling.wgsl` is still the same. Do not copy a shader from one project to the other without comparing them. The browser host has its own WGSL.

Custom optical kernels are compiled to pipelines at run time. The cache reuses the least recently used entries and grows when one frame needs more.

## Hot reload

`mosaic_preview` reloads `.mosaic` files and keeps their state. No compiler is involved.

`HotRunner` in `mosaic_hot` swaps compiled Blood code between frames. A plugin must export hot ABI version 1 and the hash of its state type, and a library that does not match is refused before its entry function is called. Blood `v0.0.25` can only load its `dylib` output into a host built with `--export-rt`, so the runner builds a `cdylib`. The state is one `u64` for now.

## Web

`just build-wasm` builds `packages/mosaic_web` into a WebAssembly module that imports nothing. `web/index.html` mounts it with these files:

- **`web/mosaic_host.js`** forwards input, clipboard, history and text measurements.
- **`web/mosaic_stream.js`** decodes the frames. They are streams of records with variable lengths, and the module and the page must agree on web ABI version 5.
- **`web/ABI.md`** describes the retained batches, text masks, platform services, GPU interface and shared proof scene.
- **`web/mosaic_renderer.js`** composes frames on the GPU and caches text, outlines and shadows in texture atlases. It uses `web/mosaic_paint.js` for paints and masks and `web/mosaic_text.js` for text.
- **`web/mosaic_web.js`** (WebGPU) and **`web/mosaic_webgl.js`** (WebGL2) draw directly to the visible canvas, including gradient stacks and refracting glass. If neither backend is available, Canvas 2D draws glass with blur and tint only.

`just test-web` runs the tests in Node with the real module, a fake page and no GPU. They are part of the gate. Browser checks run separately.

Known differences from the native renderer:

- Translucent colors blend in sRGB, not in linear light.
- Custom optical kernels and the liquid contour kernels do not run. The browser console names what is left out.
- Light spills are left out, and nothing says so.
- Tooltips, the find bar and selection of static text are missing, and carets do not follow right-to-left order.

## Headless rendering

`just run`, the example launchers and `just preview` open real windows by default. Agents must explicitly use `MOSAIC_HEADLESS=1` or `just render-headless` to run, test and capture apps unless the user asks for a visible window. A virtual window needs no SDL video, Wayland, X11 or accessibility session. Windows share an in-memory clipboard. On Linux, headless startup sets `NODEVICE_SELECT=1` for the process so Mesa cannot probe displays during adapter selection. Unset the flag or use `0` or `false` for normal windows.

```sh
nix develop -c just render-headless music_app /tmp/music.png
MOSAIC_HEADLESS_EVENTS='wait:2;key:+;resize:800,600' nix develop -c just render-headless counter_mosaic /tmp/count.png 5
nix develop -c just render-headless mosaic_preview /tmp/preview.png 3 ./examples/counter_mosaic/counter.mosaic
```

Pass a package name or executable path, a PNG path, a frame count (default 5), then any app arguments. On Linux the recipe uses llvmpipe. Set `MOSAIC_HEADLESS_GPU=1` to allow the normal Vulkan adapter selection. Direct runs use the normal adapter unless you select an ICD. For example, inside `nix develop` after `just build`:

```sh
env -u DISPLAY -u WAYLAND_DISPLAY VK_DRIVER_FILES="$MOSAIC_LVP_ICD" \
  MOSAIC_HEADLESS=1 MOSAIC_MAX_FRAMES=5 MOSAIC_DUMP_PPM=/tmp/app.ppm build/music_app
```

- `MOSAIC_MAX_FRAMES` stops the runtime after that many successful app frames. Zero or unset leaves it running. `MOSAIC_DUMP_PPM` writes the latest frame as RGB. Use `renderer.read_pixels(width, height)` for RGBA. Use `MOSAIC_INSPECT=1` with `MOSAIC_DUMP_INSPECTOR_PPM` for a separate Inspector capture after the first layout.
- `MOSAIC_HEADLESS_SIZE=1200x800` overrides the first window's logical size. `MOSAIC_HEADLESS_SCALE=1.5` sets pixel density for all windows (default 1, range 0.125 to 8, up to 8192 physical pixels per axis).
- `MOSAIC_HEADLESS_EVENTS` targets the first window. Separate actions with semicolons or newlines. One action is queued after each successful frame, starting after frame one. `wait:N` sets the gap in frames from startup or the previous action. Allow one more frame to see the result. For example, `wait:2;move:100,50;down:100,50;move:140,70;up:140,70;text:hello;key:F12;quit` drags, types, toggles the Inspector and exits.
- Coordinates are logical pixels. Other actions include `scroll:0,-1` and `resize:800,600`. Keys send a press and release for a single ASCII character, Escape, Enter, Tab, Space, Backspace, Delete, F12, Left, Right, Up, Down, Home or End. Text takes the remainder of one directive as UTF-8. Invalid directives and directives over 1024 bytes are ignored, as are scripts over 16384 bytes. Tests can queue a single action immediately with `window.headless_event(c"key:F12")`.

## Commands

All commands run in the pinned Nix flake. On Linux:

```sh
nix develop -c just gate                # everything below up to build, plus the web tests
nix develop -c just check               # shader copy, documented facts, types and lint
nix develop -c just test                # all Blood tests, uncached, on llvmpipe
nix develop -c just test-asan           # packages with C code under AddressSanitizer
nix develop -c just test-ubsan          # the same under UndefinedBehaviorSanitizer
nix develop -c just build               # all 17 native binaries
nix develop -c just test-cli            # scaffold, build, render and serve a standalone app
nix develop -c just test-headless       # scripted capture with a fake display socket on Linux
nix develop -c just test-mobile         # SDL callback lifecycle with the counter shared library
nix develop -c just test-web            # the WebAssembly module and its Node tests
nix develop -c just smoke-window        # windows, preview, AT-SPI and Vulkan validation under Xvfb
nix develop -c just check-portability   # what Linux can show about other targets
```

To run something:

```sh
nix develop -c just run                 # glass_demo
nix develop -c just run-liquid-glass
nix develop -c just run-components
nix develop -c just run-chat
nix develop -c just run-markdown
nix develop -c just run-a2ui
nix develop -c just run-dashboard
nix develop -c just run-mail
nix develop -c just run-music
nix develop -c just run-settings
nix develop -c just run-editor
nix develop -c just run-counter
nix develop -c just run-glass-mosaic
nix develop -c just preview file.mosaic
```

After editing the view of an example, run `just compile-mosaic` to update its generated Blood code.
