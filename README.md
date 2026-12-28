# Mosaic (Blood)

Rewriting the **Mosaic** GPU-accelerated, reactive, multi-platform GUI framework in [Blood](https://github.com/anomalyco/blood) (`anomalyco/blood` `v0.0.25`).

## Workspace Packages

- `packages/mosaic_core` — pure-Blood 2D geometry (`Point`/`Vec2`/`Size`/`Edges`/`Rect`), linear RGBA + Ottosson Oklab color, and push-pull reactive graph (`State` / `Derived` / `Effect` / `Scope` / `batch` / `flush`)
- `packages/mosaic_layout` — pure-Blood incremental flex/stack layout engine (`Row`/`Col`/`Stack`, `Fill`/`Fr`/`Px`/`MinContent`, dirty-ancestor propagation, clean-subtree skip)
- `packages/mosaic_render` — backend-agnostic retained paint IR (`Scene`, `PaintCmd`, superellipse `Shape`, Oklab/Oklch gradients, strokes, shadows, clips, `BackdropFilter` Liquid Glass refraction & lights)
- `packages/mosaic_platform` — Mosaic-owned C ABI (`mosaic_platform.h`) backed by SDL3 (Wayland/X11/Metal/Win32 surface extraction, HiDPI logical vs physical pixels, safe-area insets, system theme, discrete vs continuous scroll, demand-driven event loop; zero `SDL_*` leakage)
- `packages/mosaic_render_wgpu` — `wgpu-native` v29 GPU backend sharing Rust Mosaic's WGSL shaders (`shape.wgsl` + `gradient.wgsl`, `gaussian.wgsl`, `backdrop.wgsl`, `blit.wgsl`), supporting both standalone surfaces and embeddable `from_device` / `encode_into` rendering
- `examples/glass_demo` — interactive Phase 1 vertical slice (reactive state + incremental layout + Oklab gradient squircles + draggable multi-layer Liquid Glass with Gaussian frost, Snell refraction, chromatic dispersion, and live cursor-tracking bezel specular lighting)

## Development Environment

This repository uses a Nix flake pinning `blood v0.0.25`, `wgpu-native v29.0.1.1`, `clang`, `lld` (`wasm-ld`), `sdl3`, Wayland/XCB/`xkbcommon`, FreeType, HarfBuzz, Fontconfig, and Vulkan.

```sh
nix develop -c just check
nix develop -c just test
nix develop -c just run
```
