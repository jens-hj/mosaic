# Mosaic Blood

Rewriting the **Mosaic** GPU-accelerated, reactive, multi-platform GUI framework in [Blood](https://github.com/anomalyco/blood) (`anomalyco/blood`).

## Development Environment

This repository uses a Nix flake pinning:
- `blood` `v0.0.25`
- `wgpu-native` `v29.0.1.1` (matching Mosaic's WGSL shaders & WebGPU v29 API)
- `clang` + `lld` (`wasm-ld` for `wasm32`)
- `sdl3`, `freetype`, `harfbuzz`, `fontconfig`, `wayland`, `libxcb`, `libxkbcommon`, `vulkan-loader`, `dbus`

```sh
nix develop
just test
just run
```

## Reference Implementation

The existing Rust Mosaic workspace lives at `/home/j/repos/mosaic-workspace/mosaic` (design reference, layout semantics, reactive model, `view!` DSL syntax, and WGSL shaders).
