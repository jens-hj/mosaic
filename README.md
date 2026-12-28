# Mosaic (Blood)

**Mosaic** is a GPU-accelerated, reactive, multi-platform GUI framework written in [Blood](https://github.com/anomalyco/blood) (`v0.0.25`) over `wgpu-native` v29, SDL3, HarfBuzz + FreeType + Fontconfig, POSIX `dlopen` hot-reload, and browser WebGPU + WebAssembly (`wasm32-unknown-unknown`).

## Workspace Architecture (21 Packages, Tools & Examples)

### Pure-Blood Core (Zero FFI, 100% Headless-Testable & WASM-Ready)

- **`packages/mosaic_core`** — 2D geometry (`Point`, `Vec2`, `Size`, `Edges`, `Rect`), linear RGBA + Ottosson Oklab color, Catppuccin Mocha/Latte semantic `Palette` & `Theme` with Oklab cross-fade, push-pull reactive graph (`State`, `Derived`, `Effect`, `Scope`, `batch`, `flush`), cubic Bézier easing, damped harmonic springs (`Spring`, `SpringMotion`), and retargetable transitions (`AnimatedF32`, `AnimatedColor`, `AnimatedPoint`, `AnimatedRect`).
- **`packages/mosaic_layout`** — Incremental generational `LayoutTree` with clean-subtree skip, `Row`/`Col`/`Stack`/`Grid` (2D CSS-style `Px`/`Fr`/`Auto` tracks and spans), `Fill`/`Fr`/`Px`/`Pct`/`Auto`/`MinContent` sizing, margins, `aspect_ratio`, `align_self`, 9-point `Place`, visual `translate`, `scroll_offset`, `z_index`, `content_size`, flex shrink/wrap, non-doubling `SAFE_*` safe-area consumption, and viewport-flipping `place_anchored_overlay`.
- **`packages/mosaic_render`** — Backend-agnostic retained paint IR (`Scene`, `PaintCmd`, superellipse `Box`, `Ellipse`/`Arc`, polyline `Path`, solid + Oklab/Oklch `Linear`/`Radial`/`Angular`/`Diamond`/`Mesh`/`Stack` gradients, strokes, shadows, `LightSpill`, `TextRun`, `ImageDraw`, `PushLayer`/`PopLayer` + `MaskSpec`, analytical & inverted clips, `BackdropFilter` Liquid Glass + `SamplingKernel` + `FieldProgram` + `SurfaceProfile.Program`, `PushForegroundBackdrop`/`PopForegroundBackdrop`, and pure-Blood `SvgIcon` SVG parser + adaptive Bézier/elliptical-arc tessellator).
- **`packages/mosaic_widgets`** — Retained `UiTree` / `ElementId` arena with scope-per-element disposal, cascading `InheritedTextStyle`, `ThemeRegistry` (`ThemeScheme` Oklab cross-fade + SVG tokens), per-element `ElementTransition` (`UiTree.tick`), `EventCtx` & ancestor bubbling, `@layout` rect-change tracking, `z_index` sorting, `ElementCursor`, tooltips, keyed `Reconciler`, O(visible) `VirtualList` (100,000+ rows), `Slider`, spring `Toggle`, `ScrollState` + draggable scrollbar, multi-line `EditBuffer` (selection, double-click word select, vertical arrows, undo/redo, IME preedit), `Checkbox`, `RadioGroup`, `ProgressBar`, `Tabs`, `SelectState` dropdown, `TooltipState`, `PopoverState`, `ModalState`, `SplitPaneState`, `ReorderListState` (spring sibling displacement), and rich `AccessibilityTree` projection.
- **`packages/mosaic_markdown`** — CommonMark + GFM parser (H1–H6, paragraphs, bold/italic/strikethrough/inline-code/links, fenced code blocks with keyword/string/comment/number/type syntax highlighting, blockquotes, bullet/numbered/task lists, pipe tables, rules) and retained `UiTree` builder.
- **`packages/mosaic_a2ui`** — Google A2UI JSONL streaming protocol host (`surfaceUpdate`, `dataModelUpdate`, `beginRendering`, `deleteSurface`), pure-Blood JSON parser & RFC 6901 JSON Pointer data model, component catalog, action event dispatcher, and retained `UiTree` mounter.
- **`packages/mosaic_syntax`** — Declarative `.mosaic` UI DSL lexer, parser, canonical idempotent formatter, Levenshtein "did you mean?" validator (`validate_document`), Blood `v0.0.25` code generator (`codegen_blood`), and live AST evaluator (`eval_into_ui`) supporting `$state`, `$derived`, `@scheme`/`@theme`, `@component`, `@click`/`@layout` handlers, `if`/`else`, `for`, `hover`/`pressed`/`focused` blocks, SVG icons, transitions, and Liquid Glass optics.
- **`packages/mosaic_web`** — `wasm32-unknown-unknown` `cdylib` exporting pure-Blood layout, scene painting, 16-float GPU SDF/refraction command stream, and live `.mosaic` DSL evaluation to the real `navigator.gpu` WebGPU renderer in `web/mosaic_web.js` + `web/index.html`.

### Thin Platform, Text, GPU, Hot-Reload & Runtime Seams

- **`packages/mosaic_platform`** — Strictly Mosaic-owned C ABI (`mosaic_platform.h`, zero `SDL_*` leakage) backed by SDL3: Wayland/X11/Metal/Win32 native surface extraction, HiDPI logical/physical metrics, safe-area insets, system theme sync, discrete vs continuous scroll, OS cursors, clipboard, IME preedit/area, and multi-touch.
- **`packages/mosaic_text`** — HarfBuzz + FreeType + Fontconfig (`FcFontSort` fallback chain) C seam supporting italic slant, `letter_spacing`, `TextAlign`, `TextOverflow.Ellipsis`, `max_lines`, underline/strikethrough decorations, baseline/ascent/descent metrics, wrapped multi-span `RichText`, caret x/hit-testing, and HiDPI glyph rasterization.
- **`packages/mosaic_render_wgpu`** — `wgpu-native` v29 backend sharing all 14 Mosaic WGSL shaders (`shape`, `gradient`, `glyph`, `image`, `gaussian`, `backdrop`, `sampling`, `layer`, `analytic_layer`, `mask_paint`, `mask_image`, `mask_combine`, `masked_layer`, `solid_box`, `blit`), dynamic WGSL shader synthesis + 64-slot GPU LRU pipeline cache (`mosaic_wgpu_compile_backdrop`), multi-level variance-preserving blur, shelf-packed `R8Unorm` glyph atlas, sRGB image cache, nested offscreen & analytic-masked layers, `FrameTimings` telemetry, and embeddable `from_device` / `encode_into` rendering.
- **`packages/mosaic_hot`** — Native hot-reload host (`dlopen`/`dlsym` + `stat` mtime `FileWatcher` + linear `HotLibrary`) for `--emit dylib` and live `.mosaic` reloading.
- **`packages/mosaic_runtime`** — Fluent `AppConfig` & demand-driven idle `Runtime` (`wait_event_if_idle` drops idle CPU/GPU to 0%, automatic cursor sync, `ThemeRegistry`, `UiTree.tick`, `TooltipState`, and `FrameTimings`).

### Tools & Examples

- **`tools/mosaic_compile`** — CLI formatter and Blood code generator for `.mosaic` files.
- **`tools/mosaic_preview`** — Live auto-reloading `.mosaic` file previewer & Levenshtein lint inspector.
- **`examples/liquid_glass`** — 1:1 Apple-inspired Liquid Glass mirror of Rust Mosaic's `examples/liquid-glass` (exact `contour_kernel(9)`, `adjacent_kernel(11)` foreground refraction, `outside_lens` subtraction, real `.svg` icons, coupled-spring dock, demand-driven loop).
- **`examples/components_demo`** — Interactive gallery showcasing every built-in widget (`SplitPane`, `Tabs`, `Checkbox`, `RadioGroup`, `Slider`, `Toggle`, `ProgressBar`, `Select`, `Popover`, `Modal`, multi-line `EditBuffer`, spring `ReorderList`, 10k `VirtualList`, SVG icons).
- **`examples/dashboard_app`** — Flagship Bento Telemetry Dashboard combining Liquid Glass tiles, SDF polyline sparklines, angular-gradient radial arc gauges, spring drag-reorder priority board, embedded Markdown notes, and A2UI agent feed.
- **`examples/markdown_demo`** — Live CommonMark + GFM viewer with syntax-highlighted Blood code blocks.
- **`examples/a2ui_demo`** — Live streaming A2UI JSONL host with JSON Pointer bindings and interactive action dispatch.
- **`examples/chat_demo`** — 100,000-message `VirtualList` chat scale proof with Oklab Mocha/Latte cross-fade.
- **`examples/glass_demo`** — Interactive Liquid Glass Optics Playground.

## Commands

All builds run inside the pinned Nix flake (`flake.nix`):

```sh
nix develop -c just check           # blood check --all-errors + blood lint (0 findings)
nix develop -c just test            # full workspace test suite
nix develop -c just build           # build all 9 native binaries
nix develop -c just build-wasm      # compile packages/mosaic_web -> build/mosaic_web.wasm
nix develop -c just run-liquid-glass
nix develop -c just run-components
nix develop -c just run-dashboard
nix develop -c just run-markdown
nix develop -c just run-a2ui
nix develop -c just run-chat
nix develop -c just preview [file.mosaic]
```
