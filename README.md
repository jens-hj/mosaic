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

## Commands

All commands run in the pinned Nix flake. On Linux:

```sh
nix develop -c just gate                # everything below up to build, plus the web tests
nix develop -c just check               # shader copy, documented facts, types and lint
nix develop -c just test                # all Blood tests, uncached, on llvmpipe
nix develop -c just test-asan           # packages with C code under AddressSanitizer
nix develop -c just test-ubsan          # the same under UndefinedBehaviorSanitizer
nix develop -c just build               # all 15 native binaries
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
