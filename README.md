# Mosaic (Blood)

**Mosaic** is a GPU-accelerated, reactive, multi-platform GUI framework written in [Blood](https://github.com/anomalyco/blood) (`v0.0.25`) over `wgpu-native` v29, SDL3, HarfBuzz + FreeType + Fontconfig, and WebAssembly (`wasm32-unknown-unknown`).

## Workspace Architecture

### Pure-Blood Core (Zero FFI, 100% Headless-Testable & WASM-Ready)

- **`packages/mosaic_core`** — 2D geometry (`Point`, `Vec2`, `Size`, `Edges`, `Rect`), linear RGBA + Ottosson Oklab color, Catppuccin Mocha/Latte semantic `Palette` & `Theme` with Oklab cross-fade, push-pull reactive graph (`State`, `Derived`, `Effect`, `Scope`, `batch`, `flush`), cubic Bézier easing, damped harmonic springs (`Spring`, `SpringMotion`), and retargetable transitions (`AnimatedF32`, `AnimatedColor`, `AnimatedPoint`, `AnimatedRect`).
- **`packages/mosaic_layout`** — Incremental generational `LayoutTree` with clean-subtree skip, `Row`/`Col`/`Stack`/`Grid` (2D CSS-style `Px`/`Fr`/`Auto` tracks and spans), `Fill`/`Fr`/`Px`/`Pct`/`Auto`/`MinContent` sizing, flex shrink, multi-line flex wrap, and non-doubling `SAFE_*` safe-area edge consumption.
- **`packages/mosaic_render`** — Backend-agnostic retained paint IR (`Scene`, `PaintCmd`, superellipse `Box`, `Ellipse`/`Arc`, polyline `Path`, solid + Oklab/Oklch `Linear`/`Radial`/`Angular`/`Diamond`/`Mesh`/`Stack` gradients, strokes, shadows, `LightSpill`, `TextRun`, `ImageDraw`, `PushLayer`/`PopLayer`, analytical clips, and `BackdropFilter` Liquid Glass refraction + spectral chromatic aberration + bezel lights).
- **`packages/mosaic_widgets`** — Retained `UiTree` / `ElementId` arena with scope-per-element disposal, reverse painter-order hit-testing, hover/press/capture/click synthesis, Tab/Shift+Tab focus, keyed `Reconciler`, O(visible) `VirtualList` (100,000+ rows), `Slider`, spring `Toggle`, `ScrollState` + scrollbar, rich `EditBuffer` (selection, word jump, undo/redo, IME preedit), `Checkbox`, `RadioGroup`, `ProgressBar`, `Tabs`, `ModalState`, and `AccessibilityTree` projection.
- **`packages/mosaic_syntax`** — Declarative `.mosaic` UI DSL lexer, parser, canonical idempotent formatter, Blood `v0.0.25` code generator, and live AST evaluator (`eval_into_ui`) supporting `@component`, `$state`, `if`/`else`, `for`, `hover`/`pressed` blocks, and Liquid Glass optics attributes.
- **`packages/mosaic_web`** — `wasm32-unknown-unknown` `cdylib` exporting pure-Blood layout, scene painting, and live `.mosaic` DSL evaluation to the browser host in `web/mosaic_web.js` + `web/index.html`.

### Thin Platform, Text, GPU & Runtime Seams

- **`packages/mosaic_platform`** — Strictly Mosaic-owned C ABI (`mosaic_platform.h`, zero `SDL_*` leakage) backed by SDL3: Wayland/X11/Metal/Win32 native surface extraction, HiDPI logical/physical metrics, safe-area insets, system theme sync, discrete vs continuous scroll, OS cursors, clipboard, IME preedit/area, and multi-touch.
- **`packages/mosaic_text`** — HarfBuzz + FreeType + Fontconfig (`FcFontSort` fallback chain) C seam for font discovery, OpenType shaping, word wrap, multi-span rich text, caret x/hit-testing, and HiDPI glyph rasterization.
- **`packages/mosaic_render_wgpu`** — `wgpu-native` v29 backend sharing all 9 Mosaic WGSL shaders (`shape.wgsl`, `gradient.wgsl`, `glyph.wgsl`, `image.wgsl`, `gaussian.wgsl`, `backdrop.wgsl`, `sampling.wgsl`, `layer.wgsl`, `blit.wgsl`), shelf-packed `R8Unorm` glyph atlas, sRGB image cache, nested offscreen opacity layers, pooled cropped Gaussian blur targets, and embeddable `from_device` / `encode_into` rendering.
- **`packages/mosaic_runtime`** — Unified desktop/mobile `Runtime` combining `Window`, `WgpuRenderer`, `TextEngine`, `UiTree`, animated Catppuccin dark/light `Theme`, cursor cache, and frame clock.

### Tools & Examples

- **`tools/mosaic_compile`** — CLI formatter and Blood code generator for `.mosaic` files.
- **`examples/glass_demo`** — Interactive Liquid Glass Optics Playground (Snell refraction profiles, inward rim displacement, spectral chromatic aberration, 6 live sliders, spring lens magnification, arc/path/mesh/image/layer showcase).
- **`examples/chat_demo`** — 100,000-message `VirtualList` chat scale proof built on `mosaic_runtime` with live Mocha/Latte Oklab theme cross-fade and rich composer.

## Commands

All builds run inside the pinned Nix flake (`flake.nix`):

```sh
nix develop -c just check       # blood check --all-errors + blood lint (0 findings)
nix develop -c just test        # full workspace test suite
nix develop -c just build       # build glass_demo, chat_demo, mosaic_compile
nix develop -c just build-wasm  # compile packages/mosaic_web -> build/mosaic_web.wasm
nix develop -c just run         # launch Liquid Glass Optics Playground
nix develop -c just run-chat    # launch 100k-message VirtualList Chat demo
```
