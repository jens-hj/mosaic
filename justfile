set shell := ["bash", "-euo", "pipefail", "-c"]

# Run all workspace unit tests (fast incremental inner loop)
test:
    blood test

# Typecheck and lint the entire workspace
check:
    blood check
    blood lint

# Run the Phase 1 SDF + Liquid Glass interactive demo
run *ARGS:
    blood run glass_demo.main -- {{ARGS}}

# Build native binary for the interactive demo
build:
    mkdir -p build
    blood build glass_demo.main -o build/glass_demo

# Build pure-Blood core for WebAssembly
build-wasm:
    mkdir -p build
    blood build --target wasm32-unknown --emit cdylib -o build/mosaic_core.wasm packages/mosaic_core
