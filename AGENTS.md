# Mosaic Blood — Agent Guide

## Mission

Port and re-architect the **Mosaic** GPU-accelerated, reactive, multi-platform GUI framework into **Blood** (`anomalyco/blood`).

## Essential References

1. **Blood Language Skill (READ FIRST):** `.agents/skills/blood/SKILL.md` (and `.agents/skills/blood/references/`) — official Blood `v0.0.25` syntax, idioms, `std` signatures, FFI, and testing rules.
2. **Rust Mosaic Reference (read-only):** `/home/j/repos/mosaic-workspace/mosaic` — read `AGENTS.md`, `crates/mosaic-core`, `crates/mosaic-layout`, `crates/mosaic-render`, `crates/mosaic-render-wgpu` (especially WGSL shaders like `backdrop.wgsl`, `sampling.wgsl`, SDF pipelines), `crates/mosaic-widgets`, and `crates/mosaic-syntax`. Do **not** modify files in `/home/j/repos/mosaic-workspace` unless explicitly asked.
3. **Upstream Blood `pkg/ui` reference:** `https://github.com/anomalyco/blood` (`pkg/ui` already demonstrates `package.blood` FFI linking against `wgpu-native` v29, Wayland/XCB, Cocoa/Metal, Win32/D3D12, Android, iOS, and `ui.web`).

## Architecture Direction

- **Pure Blood core:** Reactivity, retained tree, layout engine, styling/theming (using Blood's typed `needs`/`provide` capabilities where cleaner than thread-locals), widgets, scene graph, and eventually a Svelte-style `.mosaic` frontend compiler (or native Blood DSL).
- **Thin native platform seam (do NOT port `winit` line-by-line):** Use either **SDL3** via flat C FFI or thin per-OS native shims (`.m` Objective-C for macOS/iOS, C for Linux/Windows, Kotlin/JNI for Android, JS for Web) behind a minimal C ABI (`mosaic_platform.h`), plus **`wgpu-native` v29** (desktop/mobile) and browser WebGPU (WASM), **HarfBuzz + FreeType** for text, and **`accesskit_c`** for accessibility.
- **Keep WGSL shaders shared:** Reuse Mosaic's WGSL shaders directly on `wgpu-native` and WebGPU.

## Toolchain & Commands

All builds run inside the pinned Nix flake (`flake.nix`, Blood `v0.0.25`, `wgpu-native` `v29.0.1.1`, `clang`, `wasm-ld`, `sdl3`, Wayland/XCB/FreeType/HarfBuzz):

- Fast inner loop: `nix develop -c blood test`
- Full gate: `nix develop -c just check`
- Run binary: `nix develop -c blood run`
- WASM build: `nix develop -c just build-wasm`

## Workstation Etiquette

- **CPU throttling:** Run heavy compiles/tests with `taskset -c 2-15 nice -n 19 ionice -c 3` so desktop CPUs 0–1 remain responsive.
- **Shared GPU:** Before running heavy RX 9070 XT GPU jobs on Desktop, check `/mnt/kingston/repos/matter-dashboard/scripts/gpu-free.sh rx9070xt` (respect live user GPU claims).
- **Log hygiene:** Redirect verbose compiler/test/Nix output to `/tmp/mosaic-blood/*.log` and print only concise summaries or failure tails.
- **Shared worktree safety:** Never use `git reset --hard`, `git checkout --`, `git clean`, `git stash`, or `git add -A`. Stage explicit paths only.
