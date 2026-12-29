# Mosaic (Blood)

**Mosaic** is a GPU-accelerated, reactive GUI framework written in [Blood](https://github.com/anomalyco/blood) `v0.0.25`. It draws with `wgpu-native` `v29.0.1.1`, opens windows with SDL3, shapes text with HarfBuzz and FreeType, and speaks to screen readers through AccessKit. A WebAssembly build runs in the browser.

It is a port of Rust Mosaic and is developed and tested on Linux x86_64. See [Platform support](#platform-support) for what has been shown to work elsewhere.

## Packages

The workspace has 28 members: 13 packages, 2 tools and 13 examples.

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
- **`packages/mosaic_text`**: shaping, bidirectional text, line breaking, font fallback and glyph rasterization with HarfBuzz, FreeType, Fontconfig, FriBidi and libunibreak.
- **`packages/mosaic_render_wgpu`**: the GPU renderer. See [Shaders](#shaders).
- **`packages/mosaic_hot`**: file watching and hot reload. See [Hot reload](#hot-reload).
- **`packages/mosaic_runtime`**: `AppConfig` and `Runtime`, which connect a window, the renderer, text and a `UiTree`. The event loop sleeps while nothing changes. `Ctrl+Shift+I` or `F12` opens the inspector, and `Ctrl+Shift+P` shows frame timings.

### Tools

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

The examples show user interfaces, not finished products, and all their data is built in:

- **`text_editor_app` does not touch your files.** Save keeps the text in memory only, and closing the app loses it.
- **`music_app` makes no sound.** Playback is simulated by a clock that moves the progress bar.

## Platform support

- **Tested** means that the tests and programs ran there.
- **Builds** means that all programs build there. No target is at this level yet.
- **Compiles only** means that the C sources compile for it on Linux. Nothing was linked or run.
- **Not supported** means that parts are missing.

| Target | Level | Evidence |
| --- | --- | --- |
| Linux x86_64 | Tested | `just gate` and `just smoke-window` on llvmpipe. The five larger apps also ran on a Radeon RX 9070 XT without Vulkan validation messages. |
| Linux aarch64 | Compiles only | The development shell evaluates too. |
| macOS arm64 | Compiles only | The development shell evaluates too. Building is unverified: the job for it in `.github/workflows/gate.yml` has not run yet. |
| Windows x86_64 | Compiles only | This includes the hot-reload shim. There is no development shell, and no accessibility adapter. |
| Web | Tested in Node | See [Web](#web). |
| iOS, Android | Not supported | The code that finds the drawing surface compiles. The input and display integration of Rust Mosaic has no counterpart here. |

`just check-portability` repeats the compile and evaluation checks. The iOS and Android branches are compiled against macOS and musl headers, because their own are not available there.

### Accessibility

`mosaic_platform` publishes the widget tree through AccessKit `0.24.0`.

- **Linux x86_64:** tested live over AT-SPI. `packages/mosaic_runtime/test_atspi.py` finds a button by name, presses it and reads the changed text. It runs in `just smoke-window`.
- **macOS arm64:** the adapter compiles, but has never run.
- **Windows, iOS, Android and the web:** there is no adapter.

## Shaders

`packages/mosaic_render_wgpu/shaders` holds 15 WGSL shaders. `scripts/sync-shaders.py` embeds them in Blood, and the gate checks that the copy is current.

They started from Rust Mosaic's shaders and 14 share a name with one of them, but the contents have diverged. Only `sampling.wgsl` is still the same. Do not copy a shader from one project to the other without comparing them. The browser host has its own WGSL.

Custom optical kernels are compiled to pipelines at run time. The cache reuses the least recently used entries and grows when one frame needs more.

## Hot reload

`mosaic_preview` reloads `.mosaic` files and keeps their state. No compiler is involved.

`HotRunner` in `mosaic_hot` swaps compiled Blood code between frames. A plugin must export hot ABI version 1 and the hash of its state type, and a library that does not match is refused before its entry function is called. Blood `v0.0.25` can only load its `dylib` output into a host built with `--export-rt`, so the runner builds a `cdylib`. The state is one `u64` for now.

## Web

`just build-wasm` builds `packages/mosaic_web` into a WebAssembly module that imports nothing. `web/index.html` mounts it with these files:

- **`web/mosaic_host.js`** forwards input, clipboard, history and text measurements.
- **`web/mosaic_stream.js`** decodes the frames. They are streams of records with variable lengths, and the module and the page must agree on web ABI version 4.
- **`web/mosaic_renderer.js`** draws on a 2D canvas, with `web/mosaic_paint.js` for paints and masks and `web/mosaic_text.js` for text.
- **`web/mosaic_web.js`** draws boxes and refracting glass with WebGPU. Without WebGPU, glass only blurs and tints.

`just test-web` runs the tests in Node with the real module, a fake page and no GPU. They are part of the gate. Browsers are not: the page was checked by hand once, in headless Brave with software WebGPU.

Known differences from the native renderer:

- Translucent colors blend in sRGB, not in linear light.
- Custom optical kernels and the liquid contour kernels do not run. The browser console names what is left out.
- Light spills are left out, and nothing says so.
- Tooltips, the find bar and selection of static text are missing, and carets do not follow right-to-left order.

## Headless rendering

Agent runs default to headless testing. When `nix develop` detects a Codex, Claude Code or Gemini CLI session, it sets `MOSAIC_HEADLESS=1`, defaults to five frames and selects llvmpipe on Linux. This covers `just run`, the other app recipes, `blood run` and direct executable launches. Other agents can use `MOSAIC_AGENT=1 nix develop`. Set overrides before entering the shell. Use `MOSAIC_HEADLESS=0` only when the user explicitly requests a visible window.

Ordinary developer shells keep their windowed defaults. `just test` uses headless windows for everyone, with the SDL queue fixture using its dummy driver. `just smoke-window` still exercises real windows on private Xvfb servers.

A virtual window needs no SDL video, Wayland, X11 or accessibility session. Windows share an in-memory clipboard. On Linux, headless startup sets `NODEVICE_SELECT=1` for the process so Mesa cannot probe displays during adapter selection. Unset the flag or use `0` or `false` for normal windows.

```sh
nix develop -c just render-headless music_app /tmp/music.png
MOSAIC_HEADLESS_EVENTS='wait:2;key:+;resize:800,600' nix develop -c just render-headless counter_mosaic /tmp/count.png 5
nix develop -c just render-headless mosaic_preview /tmp/preview.png 3 ./examples/counter_mosaic/counter.mosaic
```

Pass a package name or executable path, a PNG path, a frame count (default 5), then any app arguments. On Linux the recipe uses llvmpipe. Set `MOSAIC_HEADLESS_GPU=1` to allow the normal Vulkan adapter selection. Outside an agent shell, direct runs use the normal adapter unless you select an ICD. For example, inside `nix develop` after `just build`:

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
nix develop -c just build               # all 15 native binaries
nix develop -c just test-headless       # scripted capture with a fake display socket on Linux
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
