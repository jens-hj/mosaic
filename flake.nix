{
  description = "Mosaic — GPU-accelerated reactive GUI framework in Blood";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs =
    {
      self,
      nixpkgs,
      flake-utils,
    }:
    flake-utils.lib.eachSystem
      [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ]
      (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          isLinux = pkgs.stdenv.hostPlatform.isLinux;

          bloodVersion = "0.0.25";
          bloodSources = {
            x86_64-linux = {
              url = "https://github.com/anomalyco/blood/releases/download/v${bloodVersion}/blood-${bloodVersion}-linux-x86_64.tar.gz";
              hash = "sha256-DF6Qh37aKhdFANvgLzezWwxedxp+YJGbPrQstRf9foQ=";
            };
            aarch64-linux = {
              url = "https://github.com/anomalyco/blood/releases/download/v${bloodVersion}/blood-${bloodVersion}-linux-arm64.tar.gz";
              hash = "sha256-aKDdCfQ4buijnEEghX4BX8lK+hgwypg0G7eg+ylLIkk=";
            };
            aarch64-darwin = {
              url = "https://github.com/anomalyco/blood/releases/download/v${bloodVersion}/blood-${bloodVersion}-macos-arm64.tar.gz";
              hash = "sha256-1IDxPIBaEagpKX/V3MnLDO9x+8u6yuh3Jd0+2qvb5WY=";
            };
          };

          blood = pkgs.stdenvNoCC.mkDerivation {
            pname = "blood";
            version = bloodVersion;
            src = pkgs.fetchurl bloodSources.${system};
            sourceRoot = ".";
            nativeBuildInputs = pkgs.lib.optionals isLinux [ pkgs.autoPatchelfHook ];
            buildInputs = pkgs.lib.optionals isLinux [
              pkgs.stdenv.cc.cc.lib
              pkgs.zlib
            ];
            dontConfigure = true;
            dontBuild = true;
            installPhase = ''
              runHook preInstall
              mkdir -p $out/libexec/blood $out/bin
              cp -a blood std-store $out/libexec/blood/
              if [ -e blood-dev ]; then
                cp -a blood-dev $out/libexec/blood/
              fi
              chmod +x $out/libexec/blood/blood
              ln -s ../libexec/blood/blood $out/bin/blood
              if [ -e $out/libexec/blood/blood-dev ]; then
                chmod +x $out/libexec/blood/blood-dev
                ln -s ../libexec/blood/blood-dev $out/bin/blood-dev
              fi
              runHook postInstall
            '';
            meta = with pkgs.lib; {
              description = "Blood programming language compiler and CLI";
              homepage = "https://github.com/anomalyco/blood";
              license = licenses.mit;
              platforms = [
                "x86_64-linux"
                "aarch64-linux"
                "aarch64-darwin"
              ];
            };
          };

          wgpuVersion = "29.0.1.1";
          wgpuSources = {
            x86_64-linux = {
              url = "https://github.com/gfx-rs/wgpu-native/releases/download/v${wgpuVersion}/wgpu-linux-x86_64-release.zip";
              hash = "sha256-laTZDAcQBamNA+qzSL6qawfhbrANHc25+DSPdeuX7Fo=";
            };
            aarch64-linux = {
              url = "https://github.com/gfx-rs/wgpu-native/releases/download/v${wgpuVersion}/wgpu-linux-aarch64-release.zip";
              hash = "sha256-AV/N8duuguYUp4PMOAF+U5muCSeoif6bacm2ZLxhtHo=";
            };
            aarch64-darwin = {
              url = "https://github.com/gfx-rs/wgpu-native/releases/download/v${wgpuVersion}/wgpu-macos-aarch64-release.zip";
              hash = "sha256-pXl6N7Gt9yC81dz/spHtu9W3sUvgo4dMKOY5OmVaej4=";
            };
          };

          wgpuNative = pkgs.stdenvNoCC.mkDerivation {
            pname = "wgpu-native";
            version = wgpuVersion;
            src = pkgs.fetchurl wgpuSources.${system};
            sourceRoot = ".";
            nativeBuildInputs = [ pkgs.unzip ] ++ pkgs.lib.optionals isLinux [ pkgs.autoPatchelfHook ];
            buildInputs = pkgs.lib.optionals isLinux [
              pkgs.stdenv.cc.cc.lib
              pkgs.vulkan-loader
            ];
            dontConfigure = true;
            dontBuild = true;
            installPhase = ''
              runHook preInstall
              mkdir -p $out/include $out/lib $out/share/wgpu-native
              cp -r include/* $out/include/
              cp -r lib/* $out/lib/
              if [ -d wgpu-native-meta ]; then
                cp -r wgpu-native-meta/* $out/share/wgpu-native/
              fi
              runHook postInstall
            '';
            meta = with pkgs.lib; {
              description = "Native WebGPU C library (v29)";
              homepage = "https://github.com/gfx-rs/wgpu-native";
              license = with licenses; [
                asl20
                mit
              ];
            };
          };

          accesskitVersion = "0.24.0";
          accesskitC =
            if system == "aarch64-linux" then
              # Upstream publishes Linux binaries for x86_64 only.
              pkgs.rustPlatform.buildRustPackage {
                pname = "accesskit-c";
                version = accesskitVersion;
                src = pkgs.fetchFromGitHub {
                  owner = "AccessKit";
                  repo = "accesskit-c";
                  tag = accesskitVersion;
                  hash = "sha256-xGpvZ/KjQ+N8OciXluNNWGlFmtg1GYEmsaQrX5jcm98=";
                };
                cargoHash = "sha256-Gd3of5rAZxJjRgGhCNe+HKhRgJ5grOsQlr9d19Ryl+U=";
                postInstall = ''
                  install -Dm644 include/accesskit.h $out/include/accesskit.h
                '';
              }
            else
              pkgs.stdenvNoCC.mkDerivation {
                pname = "accesskit-c";
                version = accesskitVersion;
                src = pkgs.fetchurl {
                  url = "https://github.com/AccessKit/accesskit-c/releases/download/${accesskitVersion}/accesskit-c-${accesskitVersion}.zip";
                  hash = "sha256-ZI2gHJZq2UrvkdFbOvP/sfmIwTc2hgi0QePKTpScwYY=";
                };
                nativeBuildInputs = [ pkgs.unzip ] ++ pkgs.lib.optionals isLinux [ pkgs.autoPatchelfHook ];
                buildInputs = pkgs.lib.optionals isLinux [ pkgs.stdenv.cc.cc.lib ];
                dontConfigure = true;
                dontBuild = true;
                installPhase = ''
                  runHook preInstall
                  install -Dm644 include/accesskit.h $out/include/accesskit.h
                  mkdir -p $out/lib
                  cp lib/${if isLinux then "linux/x86_64" else "macos/arm64"}/shared/libaccesskit.* $out/lib/
                  runHook postInstall
                '';
              };

          textLibs = with pkgs; [
            freetype
            harfbuzz
            fontconfig
            fribidi
            libunibreak
          ];

          linuxGuiLibs = with pkgs; [
            wayland
            wayland-protocols
            libxcb
            libxkbcommon
            vulkan-loader
            dbus
          ];

          nativeLibs =
            [
              wgpuNative
              accesskitC
              pkgs.sdl3
            ]
            ++ textLibs
            ++ pkgs.lib.optionals isLinux linuxGuiLibs;

          includePaths =
            [
              "${wgpuNative}/include"
              "${accesskitC}/include"
              "${pkgs.sdl3.dev}/include"
              "${pkgs.freetype.dev}/include/freetype2"
              "${pkgs.harfbuzz.dev}/include/harfbuzz"
              "${pkgs.fontconfig.dev}/include"
              "${pkgs.fribidi.dev}/include/fribidi"
              "${pkgs.libunibreak}/include"
            ]
            ++ pkgs.lib.optionals isLinux [
              "${pkgs.wayland.dev}/include"
              "${pkgs.libxcb.dev}/include"
              "${pkgs.libxkbcommon.dev}/include"
              "${pkgs.dbus.dev}/include/dbus-1.0"
              "${pkgs.dbus.lib}/lib/dbus-1.0/include"
            ];
        in
        {
          packages = {
            inherit blood;
            wgpu-native = wgpuNative;
            accesskit-c = accesskitC;
          };

          devShells.default = pkgs.mkShell {
            packages =
              [
                blood
                pkgs.clang
                pkgs.lld
                pkgs.pkg-config
                pkgs.just
                pkgs.git
                pkgs.nodejs
                pkgs.python3
              ]
              ++ pkgs.lib.optionals isLinux [
                pkgs.xvfb-run
                pkgs.xdotool
                pkgs.at-spi2-core
                pkgs.vulkan-validation-layers
              ]
              ++ nativeLibs;

            shellHook = ''
              export BLOOD_CC="${pkgs.clang}/bin/clang"
              export MOSAIC_WASM_CC="${pkgs.clang.cc}/bin/clang"
              export BLOOD_WASM_LD="${pkgs.lld}/bin/wasm-ld"
              export WGPU_NATIVE_DIR="${wgpuNative}"
              export SDL3_DIR="${pkgs.sdl3}"
              export CPATH="${pkgs.lib.concatStringsSep ":" includePaths}''${CPATH:+:$CPATH}"
              export LIBRARY_PATH="${pkgs.lib.makeLibraryPath nativeLibs}''${LIBRARY_PATH:+:$LIBRARY_PATH}"
              ${pkgs.lib.optionalString isLinux ''
                # Blood checks COMPILER_PATH before versioned ld.lld-* on PATH.
                # A host linker may lack the glibc required by ASan's Mesa preload.
                export COMPILER_PATH="${pkgs.lld}/bin"
                export MOSAIC_LVP_ICD="${pkgs.mesa}/share/vulkan/icd.d/lvp_icd.${pkgs.stdenv.hostPlatform.parsed.cpu.name}.json"
                export MOSAIC_VVL_DIR="${pkgs.vulkan-validation-layers}/share/vulkan/explicit_layer.d"
                export LD_LIBRARY_PATH="${pkgs.lib.makeLibraryPath nativeLibs}"
                export NIX_LDFLAGS="${pkgs.lib.concatMapStringsSep " " (p: "-rpath ${pkgs.lib.getLib p}/lib") nativeLibs}''${NIX_LDFLAGS:+ $NIX_LDFLAGS}"
              ''}
              # Apply at shell entry so blood run, just and built binaries agree.
              if [[ -n "''${CODEX_THREAD_ID:-}''${CODEX_SESSION_ID:-}''${CLAUDECODE:-}''${GEMINI_CLI:-}" || "''${MOSAIC_AGENT:-}" == 1 ]]; then
                export MOSAIC_HEADLESS="''${MOSAIC_HEADLESS:-1}"
                if [[ "$MOSAIC_HEADLESS" == 1 || "$MOSAIC_HEADLESS" == true ]]; then
                  export MOSAIC_MAX_FRAMES="''${MOSAIC_MAX_FRAMES:-5}"
                  ${pkgs.lib.optionalString isLinux ''
                    # Standalone GPU tests can enumerate adapters before opening a window.
                    export NODEVICE_SELECT=1
                    if [[ "''${MOSAIC_HEADLESS_GPU:-}" != 1 ]]; then
                      export VK_DRIVER_FILES="$MOSAIC_LVP_ICD"
                    fi
                  ''}
                fi
              fi
            '';
          };
        }
      );
}
