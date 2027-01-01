#!/usr/bin/env bash
# Runs built examples for a few frames under the Vulkan validation layer. Fails on any message.
#
# usage: scripts/validate-examples.sh [--gpu | --wayland] [EXAMPLE...]
#
# Uses llvmpipe on a private X server, or with --wayland on the compositor of WAYLAND_DISPLAY, which
# just smoke-wayland starts. With --gpu it uses the default adapter on the current display.
# Check first that the GPU is free. Without examples it runs all of them. MOSAIC_FRAMES sets the
# number of frames (default 5).
set -euo pipefail

run_one() {
    local name=$1 log status=0
    log=$(mktemp)
    # The loader names the layers it inserts, so a missing one cannot pass for a clean run.
    VK_LOADER_DEBUG=layer timeout 60s "build/$name" --frames "$MOSAIC_FRAMES" >"$log" 2>&1 || status=$?
    local adapter
    adapter=$(sed -n 's/^mosaic_wgpu: adapter=\(.*\) driver=.*/\1/p' "$log" | head -n1)
    if ((status)); then
        echo "FAILED $name exited with $status"
    elif ! grep -q 'Insert.*layer.*VK_LAYER_KHRONOS_validation' "$log"; then
        echo "FAILED $name ran without the validation layer"
    elif grep -qiE 'validation (error|warning|performance)|VUID-|mosaic_wgpu: .*error|panicked' "$log"; then
        echo "FAILED $name has validation messages"
    elif [[ -z $adapter ]]; then
        echo "FAILED $name named no adapter"
    else
        echo "ok $name, $MOSAIC_FRAMES frames on $adapter, 0 validation messages"
        rm "$log"
        return
    fi
    grep -vE '^\[Vulkan Loader\]' "$log" | tail -n 40
    rm "$log"
    return 1
}

if [[ ${1:-} == --run-one ]]; then
    run_one "$2"
    exit
fi

gpu= wayland=
case ${1:-} in
    --gpu) gpu=1; shift ;;
    --wayland) wayland=${WAYLAND_DISPLAY:?run just smoke-wayland}; shift ;;
esac
if [[ $# == 0 ]]; then
    for path in examples/*/main.blood; do set -- "$@" "$(basename "$(dirname "$path")")"; done
fi

export MOSAIC_FRAMES=${MOSAIC_FRAMES:-5} MOSAIC_WGPU_LOG=1
export VK_INSTANCE_LAYERS=VK_LAYER_KHRONOS_validation
export VK_LAYER_PATH="${MOSAIC_VVL_DIR:?run in nix develop}"
run=(xargs -P 4 -n 1 bash "$0" --run-one)
if [[ -z $gpu ]]; then
    export VK_DRIVER_FILES="${MOSAIC_LVP_ICD:?run in nix develop}"
fi
if [[ -n $wayland ]]; then
    export SDL_VIDEODRIVER=wayland SDL_VIDEO_DRIVER=wayland
    unset DISPLAY
elif [[ -z $gpu ]]; then
    export SDL_VIDEODRIVER=x11 SDL_VIDEO_DRIVER=x11
    unset WAYLAND_DISPLAY
    run=(xvfb-run -a -s "-screen 0 1400x1000x24 -noreset" "${run[@]}")
fi
printf '%s\n' "$@" | "${run[@]}"
