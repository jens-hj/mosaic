# Mosaic — Agent Guide

## Mission

Build **Mosaic**, a GPU-accelerated, reactive, multi-platform GUI framework in **Blood** (`anomalyco/blood`).

## Essential References

1. **Blood Language Skill (READ FIRST):** `.agents/skills/blood/SKILL.md` (and `.agents/skills/blood/references/`) — official Blood `v0.0.28` syntax, idioms, `std` signatures, FFI, and testing rules.
2. **Rust Mosaic Reference (read-only):** `/home/j/repos/mosaic-workspace/mosaic` — read `AGENTS.md`, `crates/mosaic-core`, `crates/mosaic-layout`, `crates/mosaic-render`, `crates/mosaic-render-wgpu` (especially WGSL shaders like `backdrop.wgsl`, `sampling.wgsl`, SDF pipelines), `crates/mosaic-widgets`, and `crates/mosaic-syntax`. Do **not** modify files in `/home/j/repos/mosaic-workspace` unless explicitly asked.
3. **Upstream Blood `pkg/ui` reference:** `https://github.com/anomalyco/blood` (`pkg/ui` already demonstrates `package.blood` FFI linking against `wgpu-native` v29, Wayland/XCB, Cocoa/Metal, Win32/D3D12, Android, iOS, and `ui.web`).

## Architecture Direction

- **Pure Blood core:** Reactivity, retained tree, layout engine, styling/theming (using Blood's typed `needs`/`provide` capabilities where cleaner than thread-locals), widgets, scene graph, and eventually a Svelte-style `.mosaic` frontend compiler (or native Blood DSL).
- **Thin native platform seam (do NOT port `winit` line-by-line):** Use either **SDL3** via flat C FFI or thin per-OS native shims (`.m` Objective-C for macOS/iOS, C for Linux/Windows, Kotlin/JNI for Android, JS for Web) behind a minimal C ABI (`mosaic_platform.h`), plus **`wgpu-native` v29** (desktop/mobile) and browser WebGPU (WASM), **HarfBuzz + FreeType** for text, and **`accesskit_c`** for accessibility.
- **WGSL shaders:** The 16 WGSL shaders in `packages/mosaic_render_wgpu/shaders` started from Rust Mosaic's and mostly share their names, but the contents have diverged. Compare before porting a change. The browser host has its own WGSL in `web/mosaic_web.js`.

## Toolchain & Commands

All builds run inside the pinned Nix flake (`flake.nix`, Blood `v0.0.28`, `wgpu-native` `v29.0.1.1`, `clang`, `wasm-ld`, `sdl3`, Wayland/XCB/FreeType/HarfBuzz):

- **Agents must run Mosaic apps headlessly** unless the user explicitly requests a visible window. Use `nix develop -c just render-headless music_app /tmp/music.png 5` for screenshots. For other app runs and interaction tests inside the shell, use `MOSAIC_HEADLESS=1 MOSAIC_MAX_FRAMES=5 VK_DRIVER_FILES="$MOSAIC_LVP_ICD" just run-music` on Linux. Adjust the frame count and use `MOSAIC_HEADLESS_EVENTS` as needed. Keep window-system regression tests on the private Xvfb servers in `just smoke-window`.
- **Keep launch commands windowed by default.** The agent supplies the headless flags. Keep `just run`, all example launchers and `just preview` free of agent detection and automatic headless overrides.
- The 3 tools build with `just build`. Run `just test-cli` to check the installer and standalone apps, including the headless renderer. Keep `tools/mosaic_cli`, `tools/install/stage.sh` and the package layout in `nix/lib.nix` in sync. The quick start is `nix run github:jens-hj/mosaic -- init hello`. Use `--mosaic-path "$PWD"` for local tests and a separate Blood database for the generated workspace.
- Fast inner loop runs selected tests with `nix develop -c blood test <target>`.
- Run the full Linux gate with `nix develop -c taskset -c 2-15 nice -n 19 ionice -c 3 just gate`. It checks shaders, documented facts, types, lint and generated views, runs uncached tests with llvmpipe and separate ASan/UBSan lanes, builds all native binaries and runs the headless, mobile callback and WASM host tests.
- Run individual lanes with `just check`, `just check-generated`, `just test`, `just test-asan`, `just test-ubsan` or `just test-web` inside the shell. Use a distinct `BLOOD_DB` per concurrent checkout.
- In `.mosaic`, a value directly follows its colon: `gap:4`, `stroke:(color:#ffffff, width:2)`, `@click:save`. The parser accepts a space there and `mosaic fmt` removes it. Line breaks between attributes, handlers and record fields stay where the author put them. Format every view you edit. This does not apply to Blood.
- Update tracked DSL output explicitly with `just compile-mosaic`. Both `just build` and `just gate` check for drift without rewriting it.
- Run timing-sensitive Xvfb window tests separately with `just smoke-window`. The driver in `scripts/platform/` checks window input, compositor pixels, preview reloads and AT-SPI. Vulkan validation covers all 15 native examples. Run only one at a time.
- `just smoke-wayland` starts a private headless Sway, checks frames, keys and resizes of the counter and validates the same 15 native examples on Wayland. Its seat has no pointer, so clicks are only tested on X11.
- On macOS run `just gate-macos` and `just smoke-window`. The latter drives Cocoa windows and needs Accessibility and Screen Recording permission.
- On Windows there is no Nix. Run `scripts/windows-deps.ps1`, which installs pinned Blood, libraries, DXC and the WARP software adapter that `MOSAIC_WARP_DLL` selects. Then run `just gate-windows` and `just smoke-window` in Git Bash. The latter needs an interactive session. It takes over the mouse, the clipboard, the screen resolution and the display scale, and drives real windows with SendInput, desktop captures and UI Automation.
- Keep paint shaders free of writes to a computed matrix column inside loops. FXC rejects them, and wgpu-native falls back to FXC where DXC is missing. `just test-headless` renders with both on Windows.
- Run `nix develop .#browser -c just test-browser` after changing `web/` or `packages/mosaic_web`. It drives Chromium, Firefox and WebKit with software rendering. Add `--project=chromium-webgl2` or a file name to run a part. The shell brings its own GL driver and fonts, since a hosted runner has neither.
- After touching C sources or `flake.nix`, run `just check-portability`. It compiles the C sources for the other targets. That is not proof that a target works, so do not raise its level in the README's support table without running there.
- `just check` runs `scripts/check-docs.py`, which compares counts, versions, paths and recipes in `README.md` and this file with the source. Correct the text when it fails.
- `just test-headless` checks the preview, Inspector and `examples/platform_probe`, including 6 conformance checks shared with the mobile host. Keep the expected count in sync with `examples/platform_probe/selftest.blood`.
- Run `just test-mobile` on Linux for the SDL/Blood callback test. Build the counter APK with `just build-android` (JDK, `ANDROID_HOME`, optional `ANDROID_NDK_HOME`). On Apple Silicon with Xcode use `just build-ios` for the unsigned device IPA or `just build-ios-sim` for the Simulator. `just smoke-ios` runs `platform_probe` on a new iPhone Simulator, checks its self-test, screenshots and crash reports, then deletes that Simulator. `scripts/platform/android.py` checks the `platform_probe` APK on a disposable Android emulator, as the `android` job in `.github/workflows/gate.yml` does.
- Keep shaders within 4 storage buffers and 15 inter-stage variables per stage. iOS gets no more from wgpu-native, so the renderer requests these limits on every platform.
- Keep the SDL callback entrypoint out of desktop manifests. Blood rejects link-only inputs in Apple static archives. Put mobile libraries and frameworks in the package response files used by `scripts/build-mobile.py`. The Zig portability check uses substitute headers and cannot establish SDK or device support.
- Blood does not pass `CPATH` to the C compiler. Name headers the way the Nix packages install them, such as `<harfbuzz/hb-ft.h>`.
- Capture the demo with `nix develop -c just render-headless glass_demo /tmp/glass.png` or build the WASM module with `nix develop -c just build-wasm`.

## Workstation Etiquette

- **CPU throttling:** Run heavy compiles/tests with `taskset -c 2-15 nice -n 19 ionice -c 3` so desktop CPUs 0–1 remain responsive.
- **Shared GPU:** Before running heavy RX 9070 XT GPU jobs on Desktop, check `/mnt/kingston/repos/matter-dashboard/scripts/gpu-free.sh rx9070xt` (respect live user GPU claims).
- **Log hygiene:** Redirect verbose compiler/test/Nix output to `/tmp/mosaic-blood/*.log` and print only concise summaries or failure tails.
- **Shared worktree safety:** Never use `git reset --hard`, `git checkout --`, `git clean`, `git stash`, or `git add -A`. Stage explicit paths only.
