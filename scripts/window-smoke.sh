#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} != --inside-xvfb ]]; then
    export SDL_VIDEODRIVER=x11 SDL_VIDEO_DRIVER=x11
    export VK_DRIVER_FILES="${MOSAIC_LVP_ICD:?run in nix develop}"
    test -r "$VK_DRIVER_FILES"
    exec xvfb-run -a -s "-screen 0 1400x1000x24" bash "$0" --inside-xvfb
fi

work=$(mktemp -d)
pid=
cleanup() {
    if [[ -n $pid ]]; then
        kill "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    fi
    rm -rf "$work"
}
trap cleanup EXIT

# The native PPM hook captures frame five. Keep rendering while xdotool
# waits for the window and exercises the keyboard input path.
MOSAIC_DUMP_PPM="$work/counter.ppm" timeout 30s build/counter_mosaic --frames 15 &
pid=$!
window=$(timeout 15s xdotool search --sync --onlyvisible --limit 1 --name 'Mosaic .* Counter')
xdotool windowfocus --sync "$window" key equal
wait "$pid"
pid=
python3 scripts/assert-ppm.py "$work/counter.ppm"
