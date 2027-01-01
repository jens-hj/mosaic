#!/usr/bin/env bash
# R-PORT-01: what a Linux host can show about the other targets. Compiling is all it shows: nothing
# is linked or run. Needs the network once, for Zig, whose C compiler brings libc headers for them.
set -euo pipefail

if [[ ${1:-} == --compile ]]; then
    target=$2 source=$3 triple=$2 flags=()
    # Zig has no iOS or Android libc. These check our branches against the closest headers.
    case $target in
        aarch64-ios) flags=(-isystem "$MOSAIC_ZIG/lib/zig/libc/include/any-darwin-any") ;;
        aarch64-android) triple=aarch64-linux-musl flags=(-D__ANDROID__ -D__ANDROID_API__=30
            -isystem "$MOSAIC_JDK/include" -isystem "$MOSAIC_JDK/include/linux") ;;
    esac
    exec "$MOSAIC_ZIG/bin/zig" cc -target "$triple" "${flags[@]}" -Wall -Werror -I"$(dirname "$source")" \
        -c "$source" -o "$MOSAIC_WORK/$target-$(basename "$source" .c).o"
fi

: "${CPATH:?run in nix develop}"
# Sources name headers as <harfbuzz/hb-ft.h>, which needs the directory above each CPATH entry too.
CPATH+=:$(tr : '\n' <<<"$CPATH" | sed -n 's|/include/[^/]*$|/include|p' | paste -sd:)
for system in aarch64-darwin aarch64-linux; do
    echo "ok $system shell evaluates to $(nix eval --raw ".#devShells.$system.default.drvPath")"
done

MOSAIC_ZIG=$(nix build --no-link --print-out-paths --inputs-from . nixpkgs#zig)
# Substitute the JDK's JNI headers for the NDK's in the musl compile only.
MOSAIC_JDK=$(nix build --no-link --print-out-paths --inputs-from . nixpkgs#jdk_headless)
export MOSAIC_JDK
MOSAIC_WORK=$(mktemp -d)
trap 'rm -rf "$MOSAIC_WORK"' EXIT
export MOSAIC_ZIG MOSAIC_WORK ZIG_GLOBAL_CACHE_DIR=$MOSAIC_WORK/cache ZIG_LOCAL_CACHE_DIR=$MOSAIC_WORK/cache

# SDL_main.h supplies an entry point, so only mobile packagers link this source.
sources=(packages/mosaic_platform/c/mosaic_mobile_entry.c)
for manifest in packages/*/package.blood; do
    while read -r source; do sources+=("$(dirname "$manifest")/$source"); done \
        < <(sed -n 's/.*c_sources: \[\(.*\)\].*/\1/p' "$manifest" | grep -o 'c/[^"]*')
done
for target in aarch64-linux-gnu aarch64-macos x86_64-windows-gnu aarch64-android aarch64-ios; do
    printf '%s\0' "${sources[@]}" | xargs -0 -P 8 -n 1 bash "$0" --compile "$target"
    magic=$(od -An -tx1 -N4 "$MOSAIC_WORK/$target-mosaic_hot.o" | tr -d ' ')
    echo "ok $target compiles ${#sources[@]} C sources (object magic $magic)"
done
