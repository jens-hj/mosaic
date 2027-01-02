<div align="center">

<img src="docs/assets/rosette.svg" width="112" height="112" alt="Mosaic Rosette">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/wordmark-light.svg">
    <img src="docs/assets/wordmark-light.svg" height="52" alt="Mosaic">
  </picture>
</h1>

**A GPU-accelerated, reactive GUI framework written in [Blood](https://github.com/anomalyco/blood).**<br>
Dynamic refracting glass, HarfBuzz text and AccessKit accessibility,<br>
from one codebase for desktop, mobile and WebAssembly.

[![gate](https://github.com/jens-hj/mosaic/actions/workflows/gate.yml/badge.svg?branch=main)](https://github.com/jens-hj/mosaic/actions/workflows/gate.yml?query=branch%3Amain)
[![Live demo: mosaicui.dev](https://img.shields.io/badge/live_demo-mosaicui.dev-dc3344?labelColor=22060a)](https://mosaicui.dev)
[![Blood v0.0.28](https://img.shields.io/badge/Blood-v0.0.28-7c0f1c?labelColor=22060a)](https://github.com/anomalyco/blood/releases/tag/v0.0.28)
[![wgpu-native v29.0.1.1](https://img.shields.io/badge/wgpu--native-v29.0.1.1-b57a1e?labelColor=22060a)](https://github.com/gfx-rs/wgpu-native/releases/tag/v29.0.1.1)
[![Listed on blood.so](https://blood.so/badges/jens-hj--mosaic.svg)](https://blood.so/project/jens-hj--mosaic/?utm_source=github&utm_medium=badge)

<a href="https://mosaicui.dev"><img src="docs/assets/hero.webp" width="100%" alt="The Mosaic landing page: the word Mosaic laid in gold, ivory and crimson tiles, with a glass lens refracting the letter o"></a>

### [Open it live at mosaicui.dev →](https://mosaicui.dev)

The website is a pure Mosaic app. The Blood that drew this native frame<br>
also compiles to WebAssembly and runs in your browser on WebGPU or WebGL2.

```sh
nix run github:jens-hj/mosaic -- init hello && cd hello && nix develop -c mosaic run
```

[Quick start](#quick-start) · [Showcase](#showcase) · [Architecture](#architecture) · [Platforms](#platform-support) · [Packages](#packages) · [Development](#development)

</div>

## Real glass in 15 lines

Reactive state, a refracting dome with dispersion and a caustic, and a directional light that spills onto whatever lies behind it. This is all of [`docs/glass.mosaic`](docs/glass.mosaic):

<a href="docs/glass.mosaic"><img src="docs/assets/glass-code.svg" alt="Real glass in 15 lines of .mosaic (click to view raw docs/glass.mosaic)" width="896"></a>

<img src="docs/assets/glass.webp" width="100%" alt="The view above, rendered: a rounded glass pane bends concentric crimson rings, gathers golden light inside and throws it past its lower edge. A slider on the glass reads Bezel 46 px.">

<details>
<summary><b>See the plain Blood it compiles to</b></summary>
<br>

`mosaic compile` writes ordinary source that you can read and commit. A native build has no interpreter and no virtual tree to diff: `patch_view` compares fields and touches only the elements that read them. These are excerpts with line breaks added.

```rust
@derive(Copy, Eq)
pub struct ViewState {
    pub bezel: i64 = 46
}

// In build_view_with_state: the glass pane
let el_2 = ui.add_element(
    mosaic_layout.Style {
        direction: .Col, width: .Px(480.0), height: .Px(260.0), padding: mosaic_core.Edges.all(32.0),
        gap: 6.0, justify: .End, place: .Some(.Center) },
    mosaic_widgets.Visual {
        radii: mosaic_render.CornerRadii.all(72.0),
        glass: .Some(mosaic_render.GlassOptics { caustic: 0.75 }),
        backdrop: .Some(mosaic_render.BackdropFilter {
            rect: mosaic_core.RECT_ZERO, radii: mosaic_render.CornerRadii.all(72.0), blur_sigma: 0.0,
            refraction: .Some(mosaic_render.Refraction {
                profile: .Dome, bezel: state.bezel.to_f32(), thickness: 92.0,
                index: 1.5, dispersion: 0.6 }),
            gloss: 0.55,
            lights: [mosaic_render.Light {
                kind: .Directional { angle: 0.9, elevation: 0.5 },
                color: mosaic_core.Color.from_hex(0xffd98c), intensity: 0.6, wrap: 0.45,
                spill: .Some(mosaic_render.LightSpill {
                    intensity: 0.6, reach: 40.0, transmit: 1.0 }) }] }) },
    mosaic_widgets.INTERACTION_NONE,
)

// In patch_view: two of the three updates that `bezel` causes
if prev.bezel != next.bezel {
    if view.text_bindings.lookup("el_3") is .Some(id) {
        ui.set_text(id, "Bezel ${next.bezel} px")
    }
}
if prev.bezel != next.bezel {
    if view.prop_bindings.lookup("el_4") is .Some(id) {
        ui.set_slider_value(id, next.bezel.to_f32())
    }
}
```

</details>

Run `nix develop -c just preview docs/glass.mosaic` in a checkout and edit the file. The window reloads on save and keeps its state.

<a href="https://mosaicui.dev"><img src="docs/assets/optics-lab.webp" width="100%" alt="The Optics Lab: two glass lenses over a tiled rosette, a dock of ruby slider orbs, and the .mosaic source whose values they edit"></a>

<p align="center"><b>The Optics Lab.</b> Drag the glass, the light or a number in the source, and the rest follows. <a href="https://mosaicui.dev">Try it</a>.</p>

## What makes it different

<table>
<tr>
<td width="25%"><b>0 idle wakes</b></td>
<td>Fine-grained signals (<code>State</code>, <code>Derived</code>, <code>Effect</code>) update only what reads them. With no animation, caret or timer running, the event loop blocks on the OS without a timeout.</td>
</tr>
<tr>
<td><b>16 WGSL shaders</b></td>
<td>Signed-distance shapes, Snell refraction with dispersion, caustics, light spill, sculpted surfaces and lit liquid volumes. Optics are attributes of an element, not a post effect.</td>
</tr>
<tr>
<td><b>Complex text</b></td>
<td>HarfBuzz shapes, FreeType draws, FriBidi orders both directions and libunibreak breaks lines. Fallback goes through Fontconfig, CoreText or system font files to an embedded face.</td>
</tr>
<tr>
<td><b>Live accessibility</b></td>
<td>AccessKit publishes the widget tree. On Linux a test finds a button by name over AT-SPI, presses it and reads the changed text.</td>
</tr>
<tr>
<td><b>100,000 rows</b></td>
<td><code>VirtualList</code> lays out only what is visible. The chat example scrolls 100,000 messages, and Postbox holds 20,000.</td>
</tr>
<tr>
<td><b>One Blood codebase</b></td>
<td>The core has no C code and runs without a window. Native windows, SDL mobile callbacks and a WebAssembly module all draw the same scene. <a href="#platform-support">See what is verified where</a>.</td>
</tr>
</table>

## Showcase

Each frame below was drawn by Mosaic's own headless renderer. Switch your GitHub theme and the apps switch with it.

<table>
<tr>
<td width="50%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/vesper-dark.webp"><img src="docs/assets/vesper-light.webp" alt="Vesper music player with album art, a track list, a queue and a glass transport bar"></picture></td>
<td width="50%"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/relay-dark.webp"><img src="docs/assets/relay-light.webp" alt="Relay operations dashboard with traffic, latency, error budget and incident cards"></picture></td>
</tr>
<tr>
<td><b>Vesper</b>: a music player whose glass header and transport bend the list beneath them.</td>
<td><b>Relay</b>: an operations board of cards that you drag, resize and swap while the numbers tick.</td>
</tr>
<tr>
<td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/postbox-dark.webp"><img src="docs/assets/postbox-light.webp" alt="Postbox mail client with mailboxes, a message list and a reading pane"></picture></td>
<td><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/liquid-glass-dark.webp"><img src="docs/assets/liquid-glass-light.webp" alt="Dynamic refracting glass showcase with refracting cards, sliders and a floating dock over colored shapes"></picture></td>
</tr>
<tr>
<td><b>Postbox</b>: three-pane mail over 20,000 virtualized messages.</td>
<td><b>Dynamic refracting glass</b>: morphing sliders, a liquid switch and a spring-coupled dock lens.</td>
</tr>
</table>

Run them with `just run-music`, `just run-dashboard`, `just run-mail` and `just run-liquid-glass`. They show user interfaces, not finished products, and all their data is built in. Vesper makes no sound: a clock moves its progress bar.

## Quick start

With Git and [Nix](https://nixos.org/) flakes enabled, this creates an app and opens its window. There is nothing to clone or install.

```sh
nix run github:jens-hj/mosaic -- init hello && cd hello && nix develop -c mosaic run
```

Each project has its own `flake.nix` and `.envrc`. Run `nix develop` there or use direnv, and the shell supplies Blood, Clang, LLD, the native libraries and these commands:

| Command | What it does |
| --- | --- |
| `mosaic init hello` | Create an app. `new` is an alias. |
| `mosaic run` | Open the desktop app. `mosaic run web --port 8080` serves it to a browser. |
| `mosaic build` | Build for `desktop`, or name `web`, `android` or `ios`. Add `--release` to optimize. |
| `mosaic preview` | Reload `app.mosaic` as you edit it. |
| `mosaic compile FILE` | Print the Blood for a `.mosaic` file, or write it with `-o view_gen.blood`. |
| `mosaic fmt --check` | Check the formatting of views. Drop `--check` to rewrite them. |
| `mosaic doctor` | Check the toolchain and native libraries. |

<details>
<summary><b>Private access over SSH, forks and a persistent CLI</b></summary>
<br>

For a private repository, Nix needs GitHub read access for both the command and the generated flake. If you use Git over SSH, use the same URL for the CLI and the new project.

```sh
repo=ssh://git@github.com/jens-hj/mosaic.git
nix run "git+$repo" -- init hello --mosaic-url "$repo"
```

For a persistent command, run `nix profile install github:jens-hj/mosaic`.

For a fork or release, specify `--mosaic-url https://github.com/owner/repository.git` or `--mosaic-ref REF` to fetch its packages and set the flake input. The default upstream is `https://github.com/jens-hj/mosaic.git` on `main`. Use `--mosaic-path /absolute/path/to/checkout` to take an offline snapshot of a checkout.

</details>

<details>
<summary><b>Install without Nix</b></summary>
<br>

Once a tagged release is published, the installer downloads its Linux x86_64, Linux aarch64, macOS arm64 or Windows x86_64 archive, verifies SHA-256 and installs the tools under `~/.mosaic`. Choose one installer command below.

```sh
# For private access with an authenticated GitHub CLI
gh api repos/jens-hj/mosaic/contents/tools/install/install.sh -H "Accept: application/vnd.github.raw+json" | sh

# For public access
curl -fsSL https://raw.githubusercontent.com/jens-hj/mosaic/main/tools/install/install.sh | sh
export PATH="$HOME/.mosaic/bin:$HOME/.blood/bin:$PATH"
mosaic doctor
mosaic init hello --no-nix
```

In PowerShell on Windows, install with the following command. It prints how to add `%USERPROFILE%\.mosaic\current\bin` to `PATH`.

```powershell
irm https://raw.githubusercontent.com/jens-hj/mosaic/main/tools/install/install.ps1 | iex
```

Install [Blood 0.0.28](https://github.com/anomalyco/blood/releases/tag/v0.0.28), Clang and LLD separately. Native builds and preview need SDL3, wgpu-native, AccessKit C, HarfBuzz, FreeType, FriBidi, libunibreak and (on Linux) Fontconfig and Vulkan. The macOS arm64 previewer bundles AccessKit C, wgpu-native and libunibreak. Install its other dependencies with `brew install sdl3 harfbuzz freetype fribidi`. The Windows previewer bundles everything it needs, including the DXC shader compiler. Put `dxcompiler.dll` beside your own programs too. Without it they use the compiler that is part of Windows, which needs about a minute at startup. Native builds on Windows also need the Visual Studio C++ tools, and `scripts/windows-deps.ps1` in a checkout installs the pinned libraries. Make the libraries for native builds available to the system loader. For nonstandard headers or libraries, point `BLOOD_CC` at a Clang wrapper with the appropriate include and link flags. The release workflow is in `.github/workflows/release.yml`.

</details>

<details>
<summary><b>Build from source</b></summary>
<br>

```sh
git clone https://github.com/jens-hj/mosaic && cd mosaic
nix develop -c just run                          # open the glass demo
nix run . -- run desktop music_app               # run an example through the CLI
nix run . -- build web counter_mosaic            # build one for the browser
```

</details>

<details>
<summary><b>Project options and generated files</b></summary>
<br>

`mosaic init` takes an empty directory or defaults to the current one. Choose a package name with `--name`, a reverse DNS ID with `--bundle-id` and platforms with `--targets desktop,web,android,ios`. Desktop and web are the defaults. Selecting mobile also generates the SDL callbacks. See [Mobile builds](#mobile-builds) for SDK requirements. Use `--no-git` to skip Git initialization and staging, or `--no-nix` to skip the flake and direnv files.

Build and run refresh `view_gen.blood` from `app.mosaic` when the generated code changes. Edit `main.blood` for native event handling and `app.js` for browser handlers. The browser runs the view through Mosaic's WASM evaluator. Native-only examples require a desktop build.

Blood requires local workspace members for path dependencies, and fetched packages cannot reference external Nix headers. The CLI copies its bundled sources into the ignored `.mosaic/packages` directory and restores them on the next build or run if missing.

</details>

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg">
  <img src="docs/assets/architecture-light.svg" width="100%" alt="Mosaic architecture: .mosaic view compiles to Plain Blood alongside your app in Blood, feeding the Pure Blood core (Signals and UiTree, Incremental Layout, Scene IR), which targets the Native runtime (wgpu-native, SDL3, AccessKit, HarfBuzz, FreeType, FriBidi) for Desktop and Mobile and the WebAssembly host (WebGPU, WebGL2, Canvas 2D fallback) for Browsers.">
</picture>

Mosaic draws with `wgpu-native` `v29.0.1.1`, opens windows with SDL3 and is written in Blood `v0.0.28`. It is a port of Rust Mosaic and is developed on Linux x86_64.

## Platform support

- **Tested** means that CI runs the tests there and drives the programs in real windows or browsers. All rendering in CI uses software or virtual graphics adapters.
- **Emulated** means that CI drives `examples/platform_probe` on an emulator or simulator. It has yet to run on a physical device.

| Target | Level | Evidence |
| --- | --- | --- |
| Linux&nbsp;x86_64 | Tested | [CI](https://github.com/jens-hj/mosaic/actions/runs/53231353542) runs `just gate`, `just smoke-window` on X11 and `just smoke-wayland` on headless Sway, all on llvmpipe. That Sway has no virtual pointer, so pointer input on Wayland has no automated test. The five larger apps also ran on a Radeon RX 9070 XT without Vulkan validation messages. |
| Linux&nbsp;aarch64 | Tested | [CI](https://github.com/jens-hj/mosaic/actions/runs/53231353542) runs the same three suites on an arm64 runner, also on llvmpipe. No real GPU yet. |
| Web | Tested | [CI](https://github.com/jens-hj/mosaic/actions/runs/53231353542) runs `just test-browser` in headless Chromium on WebGPU and WebGL2 and in Firefox and WebKit on WebGL2, all on Linux x86_64 with software rendering. WebKit on Linux is not Safari. Safari itself and phones have yet to run it. See [Web](#web). |
| macOS&nbsp;arm64 | Tested | [CI](https://github.com/jens-hj/mosaic/actions/runs/53224731225) runs `just gate-macos` and `just smoke-window` with Cocoa windows and CoreText, on Metal through the virtual GPU of the runner. ASan does not look for leaks on macOS. |
| Windows&nbsp;x86_64 | Tested | [CI](https://github.com/jens-hj/mosaic/actions/runs/53231353542) runs `just gate-windows`, `just smoke-window` and the release archive on `windows-2025` with Direct3D 12 on the WARP software adapter, and compiles shaders with DXC. No real GPU, IME or screen reader yet. |
| Android&nbsp;arm64 | Emulated | [CI](https://github.com/jens-hj/mosaic/actions/runs/53231353542) runs the arm64-v8a APK on Android 15 emulators with 4 KB and 16 KB pages. These are x86_64 images that translate arm64 code, with software rendering. No physical device yet. |
| iOS&nbsp;arm64 | Emulated | [CI](https://github.com/jens-hj/mosaic/actions/runs/53231353542) runs `just smoke-ios` on an iPhone Simulator and links the unsigned device IPA. No physical device has run it. |

`just check-portability` evaluates the other development shells and compiles the C sources for other targets on Linux, which proves neither linking nor running. It uses Zig’s Darwin and musl headers for iOS and Android respectively. It skips CoreText when Apple framework headers are absent. The Android APK build uses the actual NDK separately.

### Accessibility

`mosaic_platform` publishes the widget tree through AccessKit `0.24.0`.

- **Linux:** tested live over AT-SPI on x86_64 and aarch64. `packages/mosaic_runtime/test_atspi.py` finds a button by name, presses it and reads the changed text. It runs in `just smoke-window`.
- **macOS arm64:** Cocoa accessibility. In `just smoke-window`, a client in another process finds a button by name, presses it and reads the changed text. VoiceOver has not been tried.
- **Web:** the page rebuilds the tree as ARIA elements. In Chromium, Firefox and WebKit, `just test-browser` finds a button by role and name, clicks it and reads the changed text. No screen reader has been tried.
- **Android arm64:** the adapter needs API 29. `scripts/platform/android.py` finds a button through UI Automator, taps it and reads the changed text on an emulator. TalkBack has not been tried.
- **Windows x86_64:** UI Automation. In `just smoke-window`, a client in another process finds a button by name, invokes it and reads the changed text, at 100% and 150% display scale. Narrator has not been tried.
- **iOS arm64:** `accesskit_ios_subclassing_adapter_for_window` attaches to the UIKit window of SDL. In `just smoke-ios`, XCUITest finds a button by name in the Simulator, taps it and reads the changed text. It also types into a text field and reads its value. VoiceOver has not been tried.

### Mobile builds

The mobile recipes package `examples/counter_mosaic` by default. Pass `--app platform_probe` to run the same 6 conformance checks as the desktop self-test during mobile startup. The host logs the result and fails initialization if a check fails. Android needs the SDK and NDK. iOS needs an Apple Silicon Mac with full Xcode.

```sh
nix develop -c just build-android         # add --run to install and launch with adb
nix develop -c just build-ios             # unsigned device IPA
nix develop -c just build-ios-sim         # add --run to boot, install and launch
nix develop -c just smoke-ios             # test platform_probe on a new iPhone Simulator
```

<details>
<summary><b>SDK requirements, packaging and callbacks</b></summary>
<br>

The mobile recipes use `examples/counter_mosaic/mobile.blood`. The desktop runner stays in `examples/counter_mosaic/main.blood`. SDL owns the application loop. The mobile hook keeps the runtime and generated view between callbacks, forwards input through `Runtime.handle_host_event`, and skips presentation while suspended. `just test-mobile` exercises this boundary on Linux with a headless window and llvmpipe.

**Android** needs a JDK, Android SDK Platform 35, Build Tools 35 and an arm64-capable NDK (tested with r27d on Linux x86_64). Set `ANDROID_HOME` to the SDK root. Set `ANDROID_NDK_HOME` for a standalone NDK, or install it under `$ANDROID_HOME/ndk`.

The Gradle-free build produces `build/android/counter_mosaic.apk` for arm64-v8a, minimum API 28 and target API 35. D8 converts the SDLActivity classes from the matching SDL3 AAR into DEX bytecode. `libmain.so` exports SDL’s entrypoint and calls the Blood exports in `libmosaic.so`. SDL3 and wgpu-native ship alongside them. The debug signing key persists under `$XDG_DATA_HOME/mosaic` or `~/.local/share/mosaic`.

**iOS** needs an Apple Silicon Mac with full Xcode. The minimum deployment target matches Blood’s iOS 17.4 slices.

The device recipe links a Blood static library and packages `build/ios/Payload/Mosaic.app` as `build/ios/counter_mosaic.ipa`. Sign the unsigned IPA before device installation. The Simulator recipe targets a separate arm64 slice under `build/ios-sim`. The launcher prefers a running iOS Simulator. Set `SIMULATOR_UDID` to target a particular one.

The first build fetches pinned mobile dependencies and compiles the text stack. Later builds reuse a per-target prefix under `build/`. To add another example, implement the four `mosaic_mobile_*` exports, declare them in its manifest and pass `--app NAME`. The stored runtime can retain reactive state and scopes. Function pointers for derived computations and effects cannot cross this callback boundary.

</details>

## Packages

The workspace has 33 members, including 13 packages, 3 tools and 17 examples. The window smoke test runs all 15 native examples under Vulkan validation.

| Package | What it does |
| --- | --- |
| **Pure Blood** | No C code. Tested without a window. |
| `packages/mosaic_core` | Geometry, linear RGBA and Oklab color, themes, easing, springs, transitions, the router and the reactive graph: `State`, `Derived`, `Effect`, `Scope`, `batch` and `flush`. |
| `packages/mosaic_layout` | An incremental `LayoutTree` with rows, columns, stacks and grids, CSS-style flex sizing, wrapping, safe areas and anchored overlays. |
| `packages/mosaic_render` | The scene that every back end draws: boxes, paths, gradients, shadows, text runs, images, layers, masks, clips and dynamic refracting glass backdrops, plus an SVG icon parser. |
| `packages/mosaic_widgets` | The retained `UiTree` with styling, focus, transitions and event dispatch. Sliders, toggles, text inputs, a code editor with find and replace, selects, popovers, modals, tabs, split panes, reorderable lists and `VirtualList`. |
| `packages/mosaic_markdown` | A CommonMark and GFM parser with syntax highlighting, and a `UiTree` builder. |
| `packages/mosaic_a2ui` | A host for Google's A2UI streaming protocol with a JSON Pointer data model. |
| `packages/mosaic_syntax` | The `.mosaic` language: parser, formatter, validator with suggestions, Blood code generator (`codegen_blood`) and evaluator (`eval_view`). One attribute table drives them all. |
| `packages/mosaic_web` | The WebAssembly host. See [Web](#web). |
| **Native** | Each has a small C seam behind a Mosaic-owned header. |
| `packages/mosaic_platform` | Windows, input, IME, clipboard, cursors and themes over SDL3, and the AccessKit adapter. |
| `packages/mosaic_text` | Shaping, bidirectional text, line breaking, font fallback and glyph rasterization with HarfBuzz, FreeType, FriBidi and libunibreak. Font lookup uses Fontconfig on Linux, CoreText on Apple, system font files on Android and Windows, and an embedded DejaVu Sans fallback. |
| `packages/mosaic_render_wgpu` | The GPU renderer. See [Shaders](#shaders). |
| `packages/mosaic_hot` | File watching and hot reload. See [Hot reload](#hot-reload). |
| `packages/mosaic_runtime` | `AppConfig` and `Runtime`, which connect a window, the renderer, text and a `UiTree`. `Ctrl+Shift+I` or `F12` opens the inspector, and `Ctrl+Shift+P` shows frame timings. |
| **Tools** | Command line programs. |
| `tools/mosaic_cli` | The `mosaic` command for scaffolding, preview, formatting, diagnostics and builds. The release installers are `tools/install/install.sh` and `tools/install/install.ps1`. |
| `tools/mosaic_compile` | Formats `.mosaic` files and generates Blood code from them. |
| `tools/mosaic_preview` | Shows a `.mosaic` file and reloads it when it changes. A file with errors keeps the last good view and shows the first problem. |

<details>
<summary><b>All examples and how to run them</b></summary>
<br>

Run these recipes inside `nix develop`.

| Example | |
| --- | --- |
| `examples/landing_app` | The landing page in a native window. Run `just run-landing` from the workspace root to load the same fonts as the site. |
| `examples/landing_ui` | The shared landing page without FFI. |
| `examples/landing_web` | The same page as WebAssembly. Run `just build-site` and serve `build/site/` over HTTP. Append `?backend=webgpu`, `?backend=webgl2` or `?backend=canvas` to select a renderer. |
| `examples/liquid_glass` | A mirror of Rust Mosaic's dynamic refracting glass showcase. Run `just run-liquid-glass`. |
| `examples/glass_demo` | Controls for the optics of one glass lens. Run `just run`. |
| `examples/components_demo` | A gallery of the built-in widgets. Run `just run-components`. |
| `examples/chat_demo` | A chat with 100,000 messages in a `VirtualList`. Run `just run-chat`. |
| `examples/markdown_demo` | A Markdown viewer. Run `just run-markdown`. |
| `examples/a2ui_demo` | A scripted A2UI stream with working actions. Run `just run-a2ui`. |
| `examples/platform_probe` | Native input, multilingual text, glass, safe areas and device status. Run `just run-probe` or `just run-probe --selftest`. |
| `examples/counter_mosaic` | A small app with a view in `.mosaic`. Run `just run-counter`. |
| `examples/glass_mosaic` | A glass studio with a view in `.mosaic`. Run `just run-glass-mosaic`. |
| `examples/dashboard_app` | Relay, an operations dashboard. Run `just run-dashboard`. |
| `examples/mail_app` | Postbox, a mail client. Run `just run-mail`. |
| `examples/music_app` | Vesper, a music player. It makes no sound. Run `just run-music`. |
| `examples/settings_app` | A preferences window. Run `just run-settings`. |
| `examples/text_editor_app` | Nocturne, a code editor. **It does not touch your files.** Save keeps the text in memory only, and closing the app loses it. Run `just run-editor`. |

</details>

## Under the hood

### Shaders

`packages/mosaic_render_wgpu/shaders` holds 16 WGSL shaders. `scripts/sync-shaders.py` embeds them in Blood, and the gate checks that the copy is current. Custom optical kernels are compiled to pipelines at run time. The cache reuses the least recently used entries and grows when one frame needs more.

They started from Rust Mosaic's shaders and 14 share a name with one of them, but the contents have diverged. Only `sampling.wgsl` is still the same. Do not copy a shader from one project to the other without comparing them. The browser host has its own WGSL.

### Hot reload

`mosaic_preview` reloads `.mosaic` files and keeps their state. No compiler is involved.

`HotRunner` in `mosaic_hot` swaps compiled Blood code between frames. A plugin must export hot ABI version 1 and the hash of its state type, and a library that does not match is refused before its entry function is called. Blood `v0.0.28` can only load its `dylib` output into a host built with `--export-rt`, so the runner builds a `cdylib`. The state is one `u64` for now.

### Web

`just build-wasm` builds `packages/mosaic_web` into a WebAssembly module that imports nothing. WebGPU and WebGL2 draw directly to the visible canvas, including gradient stacks and refracting glass. If neither is available, Canvas 2D draws glass with blur and tint only.

An application can shade a box or full ellipse with a [custom fragment fill](web/ABI.md#optional-fragment-fills). Register matching WGSL and GLSL ES functions at mount and pass eight vec4 values per shape. The ordinary fill remains visible on native, on Canvas 2D and when a program is unavailable.

<details>
<summary><b>Host files, tests and known differences</b></summary>
<br>

`web/index.html` mounts the module with these files:

- **`web/mosaic_host.js`** forwards input, clipboard, history and text measurements.
- **`web/mosaic_aria.js`** rebuilds the accessibility tree as ARIA elements over the canvas.
- **`web/mosaic_stream.js`** decodes the frames. They are streams of records with variable lengths, and the module and the page must agree on web ABI version 7.
- **`web/ABI.md`** describes the accessibility tree, retained batches, text masks, platform services, GPU interface and shared proof scene.
- **`web/mosaic_renderer.js`** composes frames on the GPU and caches text, outlines and shadows in texture atlases. It uses `web/mosaic_paint.js` for paints and masks and `web/mosaic_text.js` for text.
- **`web/mosaic_web.js`** draws with WebGPU and **`web/mosaic_webgl.js`** with WebGL2.

`just test-web` runs the tests in Node with the real module, a fake page and no GPU. It also checks the deterministic counter ceilings in `perf/ratchet.json`. See [the performance harness](scripts/perf/README.md) for `just perf-trace`, `just perf-oracle`, `just perf-compare` and `just perf-ratchet`.

`just test-browser` opens the counter, a form and the landing page in real browsers with software rendering. It needs the larger shell of `nix develop .#browser`, which brings Playwright and its browsers. Every test asserts that the requested backend draws and fails on any console error. The tests click, type, drag, tap, resize and paste, compare pixels, and read the result by role and name. Pass `--project firefox-webgl2` or another name from `web/browser/playwright.config.js` to run one browser.

Known differences from the native renderer:

- Translucent colors blend in sRGB, not in linear light.
- Custom optical kernels and the liquid contour kernels do not run. The browser console names what is left out.
- Light spill, liquid volumes and sculpted surfaces need WebGPU or WebGL2. Canvas 2D approximates them and says so in the console.
- Tooltips, the find bar and selection of static text are missing, and carets do not follow right-to-left order.

</details>

### Headless rendering

`just run`, the example launchers and `just preview` open real windows by default. Agents must explicitly use `MOSAIC_HEADLESS=1` or `just render-headless` to run, test and capture apps unless the user asks for a visible window. A virtual window needs no SDL video, Wayland, X11 or accessibility session. Windows share an in-memory clipboard. On Linux, headless startup sets `NODEVICE_SELECT=1` for the process so Mesa cannot probe displays during adapter selection. Unset the flag or use `0` or `false` for normal windows.

```sh
nix develop -c just render-headless music_app /tmp/music.png
MOSAIC_HEADLESS_EVENTS='wait:2;key:+;resize:800,600' nix develop -c just render-headless counter_mosaic /tmp/count.png 5
nix develop -c just render-headless mosaic_preview /tmp/preview.png 3 ./examples/counter_mosaic/counter.mosaic
```

<details>
<summary><b>GPU selection, sizes and scripted input</b></summary>
<br>

Pass a package name or executable path, a PNG path, a frame count (default 5), then any app arguments. On Linux the recipe uses llvmpipe. Set `MOSAIC_HEADLESS_GPU=1` to allow the normal Vulkan adapter selection. Direct runs use the normal adapter unless you select an ICD. For example, inside `nix develop` after `just build`:

```sh
env -u DISPLAY -u WAYLAND_DISPLAY VK_DRIVER_FILES="$MOSAIC_LVP_ICD" \
  MOSAIC_HEADLESS=1 MOSAIC_MAX_FRAMES=5 MOSAIC_DUMP_PPM=/tmp/app.ppm build/music_app
```

- `MOSAIC_MAX_FRAMES` stops the runtime after that many successful app frames. Zero or unset leaves it running. `MOSAIC_DUMP_PPM` writes the latest frame as RGB. Use `renderer.read_pixels(width, height)` for RGBA. Use `MOSAIC_INSPECT=1` with `MOSAIC_DUMP_INSPECTOR_PPM` for a separate Inspector capture after the first layout.
- `MOSAIC_HEADLESS_SIZE=1200x800` overrides the first window's logical size. `MOSAIC_HEADLESS_SCALE=1.5` sets pixel density for all windows (default 1, range 0.125 to 8, up to 8192 physical pixels per axis).
- `MOSAIC_HEADLESS_EVENTS` targets the first window. Separate actions with semicolons or newlines. One action is queued after each successful frame, starting after frame one. `wait:N` sets the gap in frames from startup or the previous action. Allow one more frame to see the result. For example, `wait:2;move:100,50;down:100,50;move:140,70;up:140,70;text:hello;key:F12;quit` drags, types, toggles the Inspector and exits.
- Coordinates are logical pixels. Other actions include `scroll:0,-1` and `resize:800,600`. Keys send a press and release for a single ASCII character, Escape, Enter, Tab, Space, Backspace, Delete, F12, Left, Right, Up, Down, Home or End. Text takes the remainder of one directive as UTF-8. Invalid directives and directives over 1024 bytes are ignored, as are scripts over 16384 bytes. Tests can queue a single action immediately with `window.headless_event(c"key:F12")`.

</details>

## Development

Every command runs in the pinned Nix flake. On Linux:

```sh
nix develop -c just gate                # Linux, everything in this block
nix develop -c just check               # shader copy, documented facts, types and lint
nix develop -c just test                # all Blood tests, uncached, on llvmpipe
nix develop -c just test-asan           # packages with C code under AddressSanitizer
nix develop -c just test-ubsan          # the same under UndefinedBehaviorSanitizer
nix develop -c just build               # all 18 native binaries
nix develop -c just test-cli            # scaffold, build, render and serve a standalone app
nix develop -c just test-headless       # scripted capture with a fake display socket on Linux
nix develop -c just test-mobile         # SDL callback lifecycle with the counter shared library
nix develop -c just test-web            # the WebAssembly module and its Node tests
```

And separately:

```sh
nix develop -c just gate-macos          # native tests, ASan, UBSan, builds, headless and CLI on Darwin
nix develop -c just smoke-window        # Xvfb and AT-SPI on Linux, Cocoa and Accessibility on macOS
just gate-windows                       # native tests on WARP, builds, headless and CLI, in Git Bash
just smoke-window                       # Win32 windows, SendInput and UI Automation on Windows
nix develop -c just smoke-wayland       # frames, keys, resizes and Vulkan validation on headless Sway
nix develop .#browser -c just test-browser # clicks and pixels in Chromium, Firefox and WebKit
nix develop -c just check-portability   # what Linux can show about other targets
nix develop -c just build-wasm          # the browser module on its own
nix develop -c just compile-mosaic      # update generated Blood after editing an example's view
nix develop -c just preview file.mosaic # reload a view as you edit it
```

`just check` also compares the counts, versions, paths and recipes in this README with the source. Contributors and coding agents should start with [`AGENTS.md`](AGENTS.md).

## License

Mosaic is dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), at your option.
