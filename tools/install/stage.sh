#!/bin/sh
# Shared runtime layout for the flake package and release archives.
set -eu
prefix=$1
sdk=$prefix/share/mosaic
mkdir -p "$prefix/bin" "$sdk/web" "$sdk/examples/counter_mosaic" "$sdk/tools/mosaic_cli" "$sdk/scripts"
cp build/mosaic build/mosaic_compile build/mosaic_preview "$prefix/bin/"
cp -R packages "$sdk/"
cp web/*.js "$sdk/web/"
cp examples/counter_mosaic/main.blood examples/counter_mosaic/mobile.blood examples/counter_mosaic/package.blood "$sdk/examples/counter_mosaic/"
cp tools/mosaic_cli/app.js tools/mosaic_cli/app.mosaic tools/mosaic_cli/index.html "$sdk/tools/mosaic_cli/"
cp scripts/build-mobile.py scripts/mobile-deps.sh "$sdk/scripts/"
cp flake.nix flake.lock "$sdk/"
cp -R nix "$sdk/"
