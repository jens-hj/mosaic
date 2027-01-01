#!/usr/bin/env bash
# Build the static text stack and install the matching SDL3 and wgpu-native
# artifacts into a fresh, per-SDK prefix. No mobile downloads in the desktop gate.
set -euo pipefail
platform=$1 prefix=$2 work=$3
root=$PWD

nixpkg() {
    (cd "$root"; nix build --inputs-from . --no-link --print-out-paths "nixpkgs#$1")
}

source_tree() {
    local src
    src=$(nixpkg "$1.src")
    mkdir "$1"
    if [[ -d $src ]]; then
        cp -RL "$src/." "$1/"
        chmod -R u+w "$1"
    else
        tar xf "$src" --strip-components=1 -C "$1"
    fi
}

release() {
    nix store prefetch-file --json --expected-hash "$2" "https://github.com/$1" |
        python3 -c 'import json, sys; print(json.load(sys.stdin)["storePath"])'
}

cmake_install() {
    local project=$1
    shift
    cmake -S "$project" -B "build-$project" -G Ninja "${options[@]}" \
        -DCMAKE_BUILD_TYPE=Release -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
        -DCMAKE_INSTALL_PREFIX="$prefix" -DCMAKE_INSTALL_LIBDIR=lib "$@"
    cmake --build "build-$project" --target install --parallel 6
}

export PATH="$(nixpkg cmake)/bin:$(nixpkg ninja)/bin:$PATH"
mkdir -p "$prefix/include/harfbuzz" "$prefix/lib"
cd "$work"
kit=$(release AccessKit/accesskit-c/releases/download/0.24.0/accesskit-c-0.24.0.zip \
    648da01c966ad94aef91d15b3af3ffb1f988c137368608b441e3ca4e949cc186)
python3 -m zipfile -e "$kit" kit
cp kit/*/include/accesskit.h "$prefix/include/"
if [[ $platform == android ]]; then
    options=(-DCMAKE_TOOLCHAIN_FILE="$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake"
             -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-28)
    host=aarch64-linux-android
    export PATH="$(dirname "$CC"):$PATH" AR=llvm-ar RANLIB=llvm-ranlib STRIP=llvm-strip
    wgpu=android-aarch64
    digest=721741f1b05a20c1738166bedf7a5efb2ba4b382da689526d3fc33de22bdd573
    sdl=$(release libsdl-org/SDL/releases/download/release-3.4.22/SDL3-devel-3.4.22-android.zip \
        803fe14168ce74c638b16a1188d845e893cc52f934795af4cd934861907c3907)
    python3 -m zipfile -e "$sdl" sdl
    python3 -m zipfile -e sdl/SDL3-*.aar aar
    cp -R aar/prefab/modules/SDL3-Headers/include/SDL3 "$prefix/include/"
    cp aar/prefab/modules/SDL3-shared/libs/android.arm64-v8a/libSDL3.so "$prefix/lib/"
    cp aar/classes.jar "$prefix/SDL3.jar"

    # AccessKit-C 0.24.0 locks accesskit_android 0.10.0. Its injecting adapter
    # registers natives on Delegate, which must be on the app's class path.
    # The shared arm64 library has 4 KiB LOAD segments. Relink the archive instead.
    cp kit/*/lib/android/arm64-v8a/static/libaccesskit.a "$prefix/lib/"
    delegate=$(nix store prefetch-file --json --expected-hash \
        ad26b08e8e407a76aa8c80f23fcbfba890b83d22596e274989937589149082ec \
        https://static.crates.io/crates/accesskit_android/accesskit_android-0.10.0.crate |
        python3 -c 'import json, sys; print(json.load(sys.stdin)["storePath"])')
    tar -xzf "$delegate" --strip-components=5 -C "$prefix" \
        accesskit_android-0.10.0/java/dev/accesskit/android/Delegate.java
    { head -1 "$prefix/Delegate.java"; cat kit/*/LICENSE-MIT; } > "$prefix/AccessKit-LICENSE.txt"
else
    host=aarch64-apple-darwin
    options=(-DCMAKE_SYSTEM_NAME=iOS -DCMAKE_OSX_ARCHITECTURES=arm64
             -DCMAKE_OSX_SYSROOT="$SDKROOT" -DCMAKE_OSX_DEPLOYMENT_TARGET="$IPHONEOS_DEPLOYMENT_TARGET")
    export AR=$(/usr/bin/xcrun --find ar) RANLIB=$(/usr/bin/xcrun --find ranlib)
    if [[ $platform == iphonesimulator ]]; then
        kit_platform=ios-simulator
        wgpu=ios-aarch64-simulator
        digest=750e706765bef3744313745194774d095c916fc21d2a0e7d4d7b0bc4d0c92789
    else
        kit_platform=ios
        wgpu=ios-aarch64
        digest=e36c9913b9e5095a530fa9121c50b16a4e3dd020e1eebf601f2f47ce24d56941
    fi
    # Both Rust static libraries export this personality. Keep AccessKit's
    # definition local and leave duplicate-symbol checks enabled for the link.
    "$(nixpkg llvmPackages.llvm)/bin/llvm-objcopy" --localize-symbol _rust_eh_personality \
        kit/*/lib/"$kit_platform"/arm64/static/libaccesskit.a "$prefix/lib/libaccesskit.a"
    cat kit/*/LICENSE-MIT kit/*/LICENSE.chromium > "$prefix/AccessKit-LICENSE.txt"
    source_tree sdl3
    cmake_install sdl3 -DSDL_SHARED=OFF -DSDL_STATIC=ON -DSDL_TEST_LIBRARY=OFF
fi

archive=$(release "gfx-rs/wgpu-native/releases/download/v29.0.1.1/wgpu-$wgpu-release.zip" "$digest")
python3 -m zipfile -e "$archive" wgpu
cp -R wgpu/include/webgpu "$prefix/include/"
if [[ $platform == android ]]; then
    cp wgpu/lib/libwgpu_native.so "$prefix/lib/"
else
    cp wgpu/lib/libwgpu_native.a "$prefix/lib/"
fi

source_tree freetype
cmake_install freetype -DBUILD_SHARED_LIBS=OFF -DFT_DISABLE_HARFBUZZ=ON -DFT_DISABLE_PNG=ON \
    -DFT_DISABLE_BROTLI=ON -DFT_DISABLE_BZIP2=ON -DFT_DISABLE_ZLIB=ON -DFT_DISABLE_HVF=ON

source_tree fribidi
source_tree libunibreak
source_tree harfbuzz
flags=(-O2 -fPIC "--target=$MOBILE_TARGET")
if [[ $platform != android ]]; then flags+=(-isysroot "$SDKROOT"); fi
(
    cd fribidi
    CFLAGS="${flags[*]}" bash ./configure --host="$host" --disable-shared --enable-static --prefix="$prefix"
    make -C lib -j6 install
)
(
    cd libunibreak/src
    "$CC" "${flags[@]}" -c unibreakbase.c unibreakdef.c linebreak.c linebreakdata.c linebreakdef.c \
        eastasianwidthdef.c emojidef.c graphemebreak.c wordbreak.c
    "$AR" rcs "$prefix/lib/libunibreak.a" ./*.o
    cp ./*.h "$prefix/include/"
)
(
    cd harfbuzz/src
    if [[ $platform != android ]]; then flags+=(-DHAVE_CORETEXT); fi
    "$CXX" "${flags[@]}" -std=c++17 -fno-exceptions -fno-rtti -DHAVE_FREETYPE \
        -I"$prefix/include/freetype2" -c harfbuzz.cc
    "$AR" rcs "$prefix/lib/libharfbuzz.a" harfbuzz.o
    cp ./*.h "$prefix/include/harfbuzz/"
)
