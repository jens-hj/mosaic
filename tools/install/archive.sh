#!/usr/bin/env bash
# Package the built tools and test the installed archive from the host shell.
set -euo pipefail
target=$1
version=$2
archive=mosaic-$version-$target.tar.gz
[[ $target != windows-* ]] || archive=mosaic-$version-$target.zip
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
sh tools/install/stage.sh "$tmp/dist"
contents=(bin share)
if [[ $target == linux-* ]]; then
  case "$target" in
    linux-x86_64) loader=/lib64/ld-linux-x86-64.so.2 ;;
    linux-aarch64) loader=/lib/ld-linux-aarch64.so.1 ;;
    *) exit 1 ;;
  esac
  sudo apt-get update
  sudo apt-get install -y patchelf
  for tool in "$tmp"/dist/bin/*; do
    patchelf --set-interpreter "$loader" --remove-rpath "$tool"
  done
elif [[ $target == macos-* ]]; then
  # Homebrew lacks AccessKit and may have a different libunibreak ABI.
  # Ship both and wgpu-native from the previewer's exact store paths.
  mkdir -p "$tmp"/dist/lib "$tmp"/dist/share/licenses
  contents+=(lib)
  unibreak_src=$(nix build --inputs-from . --no-link --print-out-paths nixpkgs#libunibreak.src)
  cp "$unibreak_src/LICENCE" "$tmp"/dist/share/licenses/libunibreak-LICENCE
  tool="$tmp"/dist/bin/mosaic_preview
  while read -r lib; do
    name=${lib##*/}
    case "$name" in
      libaccesskit.dylib|libwgpu_native.dylib|libunibreak.*.dylib)
        if [[ $name != libunibreak.* ]]; then
          cp -R "${lib%/lib/*}/share/licenses/." "$tmp"/dist/share/licenses/
        fi
        install -m755 "$lib" "$tmp/dist/lib/$name"
        install_name_tool -id "@rpath/$name" "$tmp/dist/lib/$name"
        codesign --force -s - "$tmp/dist/lib/$name"
        ;;
    esac
    install_name_tool -change "$lib" "@rpath/$name" "$tool"
  done < <(otool -L "$tool" | awk '$1 ~ /^\/nix\/store\// {print $1}')
  install_name_tool -add_rpath @executable_path/../lib -add_rpath /opt/homebrew/lib "$tool"
  codesign --force -s - "$tool"
  test -s "$tmp"/dist/lib/libaccesskit.dylib
  test -s "$tmp"/dist/lib/libwgpu_native.dylib
  test -s "$tmp"/dist/lib/libunibreak.*.dylib
  # Store directories are read-only. Users must be able to remove an old SDK.
  chmod -R u+w "$tmp/dist/share/licenses"
  brew install sdl3 harfbuzz freetype fribidi
fi

if [[ $target == windows-* ]]; then
  # The tar of Windows writes zip too, unlike the one of Git Bash.
  "$SYSTEMROOT/System32/tar.exe" -a -cf "$archive" -C "$(cygpath -w "$tmp/dist")" "${contents[@]}"
else
  tar -czf "$archive" -C "$tmp/dist" "${contents[@]}"
fi
mkdir "$tmp/release"
cp "$archive" "$tmp/release/"
if [[ $target == windows-* ]]; then
  (cd "$tmp/release" && sha256sum --text "$archive" > SHA256SUMS.txt)
  # Leaves Windows itself and the two toolchains on PATH, so every other library has to come from the archive.
  system=$(cygpath "$SYSTEMROOT")
  tools=$(dirname "$(command -v blood)"):$(dirname "$(command -v clang)")
  powershell=$system/System32/WindowsPowerShell/v1.0/powershell.exe
  clean=(env -u BLOOD_CC -u BLOOD_WASM_LD -u MOSAIC_WASM_CC -u MOSAIC_WARP_DLL -u SDL3_DIR -u WGPU_NATIVE_DIR
    -u INCLUDE -u LIB -u PYTHONPATH PATH="$tools:$system/System32:$system")
  cp tools/install/{install,archive-check}.ps1 "$tmp/"
  cd "$tmp"
  export USERPROFILE MOSAIC_RELEASE_URL
  USERPROFILE=$(cygpath -w "$tmp") MOSAIC_RELEASE_URL=file:///$(cygpath -m "$tmp/release")
  "${clean[@]}" "$powershell" -NoProfile -ExecutionPolicy Bypass -File install.ps1
  bin=$tmp/.mosaic/current/bin
  test "$("${clean[@]}" "$bin/mosaic.exe" --version)" = "mosaic $version"
  "${clean[@]}" "$bin/mosaic.exe" doctor
  "${clean[@]}" "$bin/mosaic.exe" init hello --no-nix --no-git
  "${clean[@]}" "$bin/mosaic_compile.exe" hello/app.mosaic -o check.blood
  cmp <(grep -v '^namespace' check.blood) <(grep -v '^namespace' hello/view_gen.blood)
  "${clean[@]}" MOSAIC_WGPU_LOG=1 "$bin/mosaic_preview.exe" --once hello/app.mosaic
  "${clean[@]}" "$powershell" -NoProfile -ExecutionPolicy Bypass -File archive-check.ps1 \
    .mosaic/current/bin/mosaic_preview.exe hello/app.mosaic
  echo "Installed archive passed on $target"
  exit
fi
(cd "$tmp/release" && shasum -a 256 "$archive" > SHA256SUMS.txt)
HOME="$tmp" MOSAIC_RELEASE_URL="file://$tmp/release" sh tools/install/install.sh
bin="$tmp/.mosaic/bin"
test "$("$bin/mosaic" --version)" = "mosaic $version"
"$bin/mosaic" init "$tmp/hello" --no-nix --no-git
"$bin/mosaic_compile" "$tmp/hello/app.mosaic" -o "$tmp/check.blood"
if [[ $target == macos-arm64 ]]; then
  MOSAIC_HEADLESS=1 MOSAIC_WGPU_LOG=1 DYLD_PRINT_LIBRARIES=1 \
    "$bin/mosaic_preview" --once examples/counter_mosaic/counter.mosaic 2>"$tmp/dyld.log" || {
      tail -60 "$tmp/dyld.log"
      exit 1
    }
  grep 'backend=5' "$tmp/dyld.log"
  for lib in libaccesskit libwgpu_native libunibreak; do
    grep -F "/.mosaic/versions/mosaic-$version-$target-" "$tmp/dyld.log" | grep -F "/lib/$lib."
  done
  if grep -F /nix/store/ "$tmp/dyld.log"; then exit 1; fi
fi
echo "Installed archive passed on $target"
