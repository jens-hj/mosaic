#!/bin/sh
# Shared runtime layout for the flake package and release archives.
set -eu
prefix=$1
sdk=$prefix/share/mosaic
mkdir -p "$prefix/bin" "$sdk/web" "$sdk/examples/counter_mosaic" "$sdk/tools/mosaic_cli" "$sdk/scripts"
if [ "${OS:-}" = Windows_NT ]; then
    cp build/mosaic.exe build/mosaic_compile.exe build/mosaic_preview.exe "$prefix/bin/"
    # Windows looks for libraries beside the program first. SDL3_DIR is the prefix of scripts/windows-deps.ps1.
    for lib in SDL3 wgpu_native accesskit fribidi dxcompiler dxil vcruntime140; do
        cp "$SDL3_DIR/bin/$lib.dll" "$prefix/bin/"
    done
    cp -R "$SDL3_DIR/share/licenses" "$prefix/share/"
else
    cp build/mosaic build/mosaic_compile build/mosaic_preview "$prefix/bin/"
fi
cp -R packages "$sdk/"
for file in web/*.js; do
    case "$file" in *.test.js) continue ;; esac
    cp "$file" "$sdk/web/"
done
cp examples/counter_mosaic/main.blood examples/counter_mosaic/mobile.blood examples/counter_mosaic/package.blood "$sdk/examples/counter_mosaic/"
cp tools/mosaic_cli/app.js tools/mosaic_cli/app.mosaic tools/mosaic_cli/index.html "$sdk/tools/mosaic_cli/"
cp scripts/build-mobile.py scripts/mobile-deps.sh "$sdk/scripts/"
cp flake.nix flake.lock "$sdk/"
cp -R nix "$sdk/"
