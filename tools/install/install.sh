#!/bin/sh
# Install a verified release without cloning Mosaic. Also works as curl ... | sh.
set -eu

install_mosaic() (
    case "$(uname -s)-$(uname -m)" in
        Linux-x86_64) target=linux-x86_64 ;;
        Linux-aarch64|Linux-arm64) target=linux-aarch64 ;;
        Darwin-arm64) target=macos-arm64 ;;
        *) echo "No Mosaic binary for $(uname -sm). Use the Nix flake." >&2; exit 1 ;;
    esac
    base=${MOSAIC_RELEASE_URL:-https://github.com/jens-hj/mosaic/releases/latest/download}
    root=${HOME:?Set HOME before installing Mosaic}/.mosaic
    mkdir -p "$root/bin" "$root/versions"
    tmp=$(mktemp -d "$root/.install.XXXXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    trap 'exit 1' INT TERM HUP

    cd "$tmp"
    # GitHub's browser download URLs require a public release. For private
    # repositories let gh handle authentication and asset redirects.
    if [ -z "${MOSAIC_RELEASE_URL:-}" ] && command -v gh >/dev/null 2>&1 &&
        gh auth status --hostname github.com >/dev/null 2>&1; then
        gh release download --repo github.com/jens-hj/mosaic --pattern SHA256SUMS.txt --pattern "mosaic-*-$target.tar.gz"
        mv SHA256SUMS.txt sums
    else
        curl -fsSL "$base/SHA256SUMS.txt" -o sums
    fi
    archive=$(awk -v target="$target" '$2 ~ ("^mosaic-[0-9][A-Za-z0-9.+-]*-" target "[.]tar[.]gz$") { print $2 }' sums)
    case "$archive" in
        ""|*'
'*) echo "Expected exactly one Mosaic archive for $target" >&2; exit 1 ;;
    esac
    awk -v file="$archive" '$2 == file { print $1 "  " file }' sums > checksum
    if [ ! -f "$archive" ]; then curl -fsSL "$base/$archive" -o "$archive"; fi
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum -c checksum
    else
        shasum -a 256 -c checksum
    fi

    mkdir payload
    tar -xzf "$archive" -C payload
    for tool in mosaic mosaic_compile mosaic_preview; do
        test -x "payload/bin/$tool"
    done
    test -s payload/share/mosaic/web/mosaic_host.js
    test -s payload/share/mosaic/packages/mosaic_runtime/package.blood
    payload/bin/mosaic --version
    # Switch each entry by rename on the same filesystem, with the CLI last.
    release="$root/versions/${archive%.tar.gz}-${tmp##*.}"
    mv payload "$release"
    for tool in mosaic_compile mosaic_preview mosaic; do
        ln -s "$release/bin/$tool" "$tool"
        mv -f "$tool" "$root/bin/$tool"
    done
    echo "Installed Mosaic in $root/bin"
    # shellcheck disable=SC2016 # Print literal variables for the shell profile.
    case ":${PATH:-}:" in
        *":$root/bin:"*) ;;
        *) echo 'Add to your shell profile: export PATH="$HOME/.mosaic/bin:$HOME/.blood/bin:$PATH"' ;;
    esac
    case "$(blood --version 2>/dev/null || true)" in
        'blood 0.0.28'|'blood 0.0.28 '*) ;;
        *) echo 'Install Blood 0.0.28 from https://github.com/anomalyco/blood/releases/tag/v0.0.28'
           echo 'With Blood installed, run blood toolchain install 0.0.28 and blood toolchain default 0.0.28.' ;;
    esac
    echo 'Run mosaic doctor to check native prerequisites.'
)

install_mosaic
