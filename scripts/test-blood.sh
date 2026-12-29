#!/usr/bin/env bash
set -euo pipefail

export BLOOD_NO_VERDICT_CACHE=1
unset MOSAIC_DUMP_PPM  # Would force the direct pixel tests through the offscreen path.
if [[ $(uname -s) == Linux ]]; then
    export VK_DRIVER_FILES="${MOSAIC_LVP_ICD:?run in nix develop}"
    test -r "$VK_DRIVER_FILES"
fi

if [[ ${1:-} == --asan ]]; then
    export LSAN_OPTIONS="suppressions=$PWD/scripts/lsan.supp"
    if [[ -n ${MOSAIC_LVP_ICD:-} ]]; then
        # Keep Mesa loaded through LSan's exit scan. Unloading the ICD first
        # loses its global roots and reports two orphaned 56-byte allocations.
        lvp="${MOSAIC_LVP_ICD%/share/*}/lib/libvulkan_lvp.so"
        test -r "$lvp"
        export LD_PRELOAD="$lvp${LD_PRELOAD:+:$LD_PRELOAD}"
    fi
elif [[ ${1:-} == --ubsan ]]; then
    export UBSAN_OPTIONS=halt_on_error=1
fi

blood --format=compact test --all-reaching "$@" 2>&1 | awk '
    { print }
    /^ok .* executed=[1-9][0-9]* .* failed=0 skipped=0 refused=0$/ { complete = 1 }
    END { if (!complete) exit 1 }
'
