set shell := ["bash", "-euo", "pipefail", "-c"]

# Run all workspace unit tests across every package
test:
    blood test

# Typecheck, lint, and verify WGSL shader sync across the entire workspace
check:
    python3 scripts/sync-shaders.py --check
    blood check --all-errors
    blood lint

# Run the Apple-inspired Liquid Glass mirror of Rust Mosaic's `examples/liquid-glass`
run-liquid-glass *ARGS:
    blood run liquid_glass.main -- {{ARGS}}

# Run the Liquid Glass Optics Playground demo
run *ARGS:
    blood run glass_demo.main -- {{ARGS}}

# Run the 100,000-message VirtualList Chat demo
run-chat *ARGS:
    blood run chat_demo.main -- {{ARGS}}

# Run the full built-in Component Gallery demo
run-components *ARGS:
    blood run components_demo.main -- {{ARGS}}

# Run the live CommonMark/GFM Markdown viewer demo
run-markdown *ARGS:
    blood run markdown_demo.main -- {{ARGS}}

# Run the live A2UI streaming agent UI demo
run-a2ui *ARGS:
    blood run a2ui_demo.main -- {{ARGS}}

# Run the live auto-reloading .mosaic DSL previewer
preview *ARGS:
    blood run mosaic_preview.main -- {{ARGS}}

# Run the flagship Relay Cloud Operations Dashboard (.mosaic)
run-dashboard *ARGS:
    blood run dashboard_app.main -- {{ARGS}}

# Run the Vesper Liquid Glass Music Player (.mosaic)
run-music *ARGS:
    blood run music_app.main -- {{ARGS}}

# Run the Mosaic Settings Preferences App (.mosaic)
run-settings *ARGS:
    blood run settings_app.main -- {{ARGS}}

# Run the Postbox 3-Pane Mail Client (.mosaic)
run-mail *ARGS:
    blood run mail_app.main -- {{ARGS}}

# Run the Nocturne Code Editor IDE (.mosaic)
run-editor *ARGS:
    blood run text_editor_app.main -- {{ARGS}}

# Compile all `.mosaic` declarative example views into Blood (`view_gen.blood`)
compile-mosaic:
    mkdir -p build
    blood build mosaic_compile.main -o build/mosaic_compile
    ./build/mosaic_compile --namespace counter_mosaic examples/counter_mosaic/counter.mosaic -o examples/counter_mosaic/view_gen.blood
    ./build/mosaic_compile --namespace glass_mosaic examples/glass_mosaic/app.mosaic -o examples/glass_mosaic/view_gen.blood
    ./build/mosaic_compile --namespace music_app examples/music_app/app.mosaic -o examples/music_app/view_gen.blood
    ./build/mosaic_compile --namespace settings_app examples/settings_app/app.mosaic -o examples/settings_app/view_gen.blood
    ./build/mosaic_compile --namespace mail_app examples/mail_app/app.mosaic -o examples/mail_app/view_gen.blood
    ./build/mosaic_compile --namespace dashboard_app examples/dashboard_app/app.mosaic -o examples/dashboard_app/view_gen.blood
    ./build/mosaic_compile --namespace text_editor_app examples/text_editor_app/app.mosaic -o examples/text_editor_app/view_gen.blood

# Run the `.mosaic`-authored Reactive Counter example
run-counter *ARGS:
    blood run counter_mosaic.main -- {{ARGS}}

# Run the `.mosaic`-authored Liquid Glass Studio example
run-glass-mosaic *ARGS:
    blood run glass_mosaic.main -- {{ARGS}}

# Build all native binaries (demos + all 5 full .mosaic apps + compiler + previewer)
build:
    mkdir -p build
    blood build mosaic_compile.main -o build/mosaic_compile
    ./build/mosaic_compile --namespace counter_mosaic examples/counter_mosaic/counter.mosaic -o examples/counter_mosaic/view_gen.blood
    ./build/mosaic_compile --namespace glass_mosaic examples/glass_mosaic/app.mosaic -o examples/glass_mosaic/view_gen.blood
    ./build/mosaic_compile --namespace music_app examples/music_app/app.mosaic -o examples/music_app/view_gen.blood
    ./build/mosaic_compile --namespace settings_app examples/settings_app/app.mosaic -o examples/settings_app/view_gen.blood
    ./build/mosaic_compile --namespace mail_app examples/mail_app/app.mosaic -o examples/mail_app/view_gen.blood
    ./build/mosaic_compile --namespace dashboard_app examples/dashboard_app/app.mosaic -o examples/dashboard_app/view_gen.blood
    ./build/mosaic_compile --namespace text_editor_app examples/text_editor_app/app.mosaic -o examples/text_editor_app/view_gen.blood
    blood build glass_demo.main -o build/glass_demo
    blood build liquid_glass.main -o build/liquid_glass
    blood build chat_demo.main -o build/chat_demo
    blood build components_demo.main -o build/components_demo
    blood build markdown_demo.main -o build/markdown_demo
    blood build a2ui_demo.main -o build/a2ui_demo
    blood build dashboard_app.main -o build/dashboard_app
    blood build music_app.main -o build/music_app
    blood build settings_app.main -o build/settings_app
    blood build mail_app.main -o build/mail_app
    blood build text_editor_app.main -o build/text_editor_app
    blood build counter_mosaic.main -o build/counter_mosaic
    blood build glass_mosaic.main -o build/glass_mosaic
    blood build mosaic_preview.main -o build/mosaic_preview

# Build WebAssembly (`wasm32-unknown-unknown`) module for browser host
build-wasm:
    mkdir -p build
    BLOOD_CC="${MOSAIC_WASM_CC:-clang}" blood build packages/mosaic_web --target wasm32-unknown-unknown --emit cdylib -o build/mosaic_web.wasm
