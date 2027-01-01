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
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      perSystem =
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          isLinux = pkgs.stdenv.hostPlatform.isLinux;

          bloodVersion = "0.0.28";
          bloodSources = {
            x86_64-linux = {
              url = "https://github.com/anomalyco/blood/releases/download/v${bloodVersion}/blood-${bloodVersion}-linux-x86_64.tar.gz";
              hash = "sha256-ZyL0jsBAcBdZXAU5aCB3EyOFYHcQ8WV+N2aISmSDNls=";
            };
            aarch64-linux = {
              url = "https://github.com/anomalyco/blood/releases/download/v${bloodVersion}/blood-${bloodVersion}-linux-arm64.tar.gz";
              hash = "sha256-ZXYQ82osCwQUimUfLxMI9Y7zBOEfKZGkt+CtIgfbG84=";
            };
            aarch64-darwin = {
              url = "https://github.com/anomalyco/blood/releases/download/v${bloodVersion}/blood-${bloodVersion}-macos-arm64.tar.gz";
              hash = "sha256-ZwN/SxPW6OrP2fMg2sKgL59v45MmO+0G0CuigdstnuE=";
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
              cp -a blood std-store share $out/libexec/blood/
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

          # Both upstream archives use @rpath IDs. Blood links without LC_RPATH,
          # so set each dylib's ID to its store path before signing it again.
          nativeArchiveTools = [
            pkgs.unzip
          ]
          ++ (
            if isLinux then
              [ pkgs.autoPatchelfHook ]
            else
              [
                pkgs.cctools
                pkgs.fixDarwinDylibNames
                pkgs.darwin.autoSignDarwinBinariesHook
              ]
          );
          wgpuLicense = pkgs.fetchurl {
            url = "https://raw.githubusercontent.com/gfx-rs/wgpu-native/v${wgpuVersion}/LICENSE.MIT";
            hash = "sha256-x/6ljRz+SWNM2S5U/BCp2HH0snUyGkzYwJ5EkSLKrrQ=";
          };

          wgpuNative = pkgs.stdenvNoCC.mkDerivation {
            pname = "wgpu-native";
            version = wgpuVersion;
            src = pkgs.fetchurl wgpuSources.${system};
            sourceRoot = ".";
            nativeBuildInputs = nativeArchiveTools;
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
              ${pkgs.lib.optionalString (!isLinux) ''
                install -Dm644 ${wgpuLicense} $out/share/licenses/wgpu-native/LICENSE.MIT
              ''}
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
                nativeBuildInputs = nativeArchiveTools;
                buildInputs = pkgs.lib.optionals isLinux [ pkgs.stdenv.cc.cc.lib ];
                dontConfigure = true;
                dontBuild = true;
                installPhase = ''
                  runHook preInstall
                  install -Dm644 include/accesskit.h $out/include/accesskit.h
                  ${pkgs.lib.optionalString (!isLinux) ''
                    mkdir -p $out/share/licenses/accesskit-c
                    cp LICENSE* $out/share/licenses/accesskit-c/
                  ''}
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

          nativeLibs = [
            wgpuNative
            accesskitC
            pkgs.sdl3
          ]
          ++ textLibs
          ++ pkgs.lib.optionals isLinux linuxGuiLibs;

          includePaths = [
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
        import ./nix/lib.nix {
          inherit
            pkgs
            isLinux
            blood
            wgpuNative
            accesskitC
            nativeLibs
            includePaths
            ;
        };
    in
    flake-utils.lib.eachSystem systems (
      system:
      let
        env = perSystem system;
      in
      {
        inherit (env) packages apps;
        devShells.default = env.contributorShell;
        devShells.browser = env.browserShell;
      }
    )
    // {
      lib.appDevShells =
        targets:
        nixpkgs.lib.genAttrs systems (system: {
          default = (perSystem system).appShell targets;
        });
    };
}
