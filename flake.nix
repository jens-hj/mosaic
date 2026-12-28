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

          linuxGuiLibs = with pkgs; [
            wayland
            wayland-protocols
            libxcb
            libxkbcommon
            freetype
            harfbuzz
            fontconfig
            vulkan-loader
            dbus
          ];

          nativeLibs =
            [
              wgpuNative
              pkgs.sdl3
            ]
            ++ pkgs.lib.optionals isLinux linuxGuiLibs;

          includePaths =
            [
              "${wgpuNative}/include"
              "${pkgs.sdl3.dev}/include"
            ]
            ++ pkgs.lib.optionals isLinux [
              "${pkgs.freetype.dev}/include/freetype2"
              "${pkgs.harfbuzz.dev}/include/harfbuzz"
              "${pkgs.fontconfig.dev}/include"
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
                export LD_LIBRARY_PATH="${pkgs.lib.makeLibraryPath nativeLibs}"
                export NIX_LDFLAGS="${pkgs.lib.concatMapStringsSep " " (p: "-rpath ${pkgs.lib.getLib p}/lib") nativeLibs}''${NIX_LDFLAGS:+ $NIX_LDFLAGS}"
              ''}
            '';
          };
        }
      );
}
