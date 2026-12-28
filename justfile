set shell := ["bash", "-euo", "pipefail", "-c"]

# Run tests (fast incremental inner loop)
test:
    blood test

# Typecheck and lint everything
check:
    blood check
    blood lint

# Run the entry binary
run:
    blood run

# Build native binary
build:
    blood build

# Build WebAssembly module
build-wasm:
    blood build --target wasm32-unknown --emit cdylib -o build/mosaic.wasm
