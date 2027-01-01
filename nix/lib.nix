# The CLI, app shells and contributor shell share the native build environment.
{
  pkgs,
  isLinux,
  blood,
  wgpuNative,
  accesskitC,
  nativeLibs,
  includePaths,
}:
let
  inherit (pkgs) lib;
  tools = with pkgs; [
    blood
    clang
    lld
    pkg-config
    git
  ];
  nativeEnv = ''
    export BLOOD_CC="${pkgs.clang}/bin/clang"
    export MOSAIC_WASM_CC="${pkgs.clang.cc}/bin/clang"
    export BLOOD_WASM_LD="${pkgs.lld}/bin/wasm-ld"
    export WGPU_NATIVE_DIR="${wgpuNative}"
    export SDL3_DIR="${pkgs.sdl3}"
    export CPATH="${lib.concatStringsSep ":" includePaths}''${CPATH:+:$CPATH}"
    export LIBRARY_PATH="${lib.makeLibraryPath nativeLibs}''${LIBRARY_PATH:+:$LIBRARY_PATH}"
    ${lib.optionalString isLinux ''
      # Prefer the same linker for Blood and Mesa in the sanitizer lanes.
      export COMPILER_PATH="${pkgs.lld}/bin"
      export LD_LIBRARY_PATH="${lib.makeLibraryPath nativeLibs}"
      export NIX_LDFLAGS="${
        lib.concatMapStringsSep " " (p: "-rpath ${lib.getLib p}/lib") nativeLibs
      }''${NIX_LDFLAGS:+ $NIX_LDFLAGS}"
    ''}
  '';
  softwareRendering = lib.optionalString isLinux ''
    export MOSAIC_LVP_ICD="${pkgs.mesa}/share/vulkan/icd.d/lvp_icd.${pkgs.stdenv.hostPlatform.parsed.cpu.name}.json"
  '';
  mosaic = pkgs.stdenv.mkDerivation {
    pname = "mosaic";
    version = "0.1.0";
    src = lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions [
        ../flake.nix
        ../flake.lock
        ../nix
        ../workspace.blood
        ../packages
        ../examples
        ../tools/mosaic_cli
        ../tools/mosaic_compile
        ../tools/mosaic_preview
        ../tools/install/stage.sh
        ../scripts/mobile-deps.sh
        ../scripts/build-mobile.py
        ../web
      ];
    };
    nativeBuildInputs = tools;
    buildInputs = nativeLibs;
    dontConfigure = true;
    buildPhase = nativeEnv + ''
      export HOME="$TMPDIR" BLOOD_DB="$TMPDIR/blood-db"
      mkdir -p build
      blood build mosaic_cli.main -o build/mosaic
      blood build mosaic_compile.main -o build/mosaic_compile
      blood build mosaic_preview.main -o build/mosaic_preview
    '';
    installPhase = ''
      sh tools/install/stage.sh "$out"
      # A profile install and nix run have no mkShell setup hooks. Supply
      # the same tools and native search paths for child Blood invocations.
      mv "$out/bin/mosaic" "$out/bin/.mosaic"
      cat > "$out/bin/mosaic" <<'SCRIPT'
      #!${pkgs.runtimeShell}
      export PATH="${
        lib.makeBinPath (
          tools
          ++ [
            pkgs.coreutils
            pkgs.gnumake
            pkgs.python3
          ]
        )
      }:$PATH"
      ${nativeEnv}
      # Enable the unsuffixed flag variables outside an stdenv shell.
      export NIX_CC_WRAPPER_TARGET_HOST_${
        lib.replaceStrings [ "-" "." ] [ "_" "_" ] pkgs.stdenv.hostPlatform.config
      }=1
      export NIX_CFLAGS_COMPILE="${
        lib.concatMapStringsSep " " (p: "-isystem ${lib.getDev p}/include") nativeLibs
      } ''${NIX_CFLAGS_COMPILE:-}"
      export NIX_LDFLAGS="${
        lib.concatMapStringsSep " " (p: "-L${lib.getLib p}/lib") nativeLibs
      } ''${NIX_LDFLAGS:-}"
      exec @out@/bin/.mosaic "$@"
      SCRIPT
      substituteInPlace "$out/bin/mosaic" --replace-fail '@out@' "$out"
      chmod +x "$out/bin/mosaic"
    '';
    meta.mainProgram = "mosaic";
  };
  # Nothing from the fonts or the font settings of the machine.
  browserFonts = pkgs.makeFontsConf {
    fontDirectories = [ pkgs.dejavu_fonts ];
    impureFontDirectories = [ ];
    includes = [ "${pkgs.fontconfig.out}/etc/fonts/conf.d" ];
  };
  contributorShell = pkgs.mkShell {
    packages =
      tools
      ++ nativeLibs
      ++ (with pkgs; [
        just
        nodejs
        python3
      ])
      ++ lib.optionals isLinux (
        with pkgs;
        [
          xvfb-run
          xdotool
          at-spi2-core
          vulkan-validation-layers
          # just smoke-wayland
          sway-unwrapped
          grim
          wtype
        ]
      );
    shellHook =
      nativeEnv
      + softwareRendering
      + lib.optionalString isLinux ''
        export MOSAIC_VVL_DIR="${pkgs.vulkan-validation-layers}/share/vulkan/explicit_layer.d"
      '';
  };
in
{
  packages = {
    inherit blood mosaic;
    default = mosaic;
    wgpu-native = wgpuNative;
    accesskit-c = accesskitC;
  };
  apps.default = {
    type = "app";
    program = "${mosaic}/bin/mosaic";
  };

  appShell =
    targets:
    pkgs.mkShell {
      packages =
        tools
        ++ nativeLibs
        ++ [ mosaic ]
        ++ lib.optional (builtins.elem "ios" targets || builtins.elem "android" targets) pkgs.python3;
      shellHook = nativeEnv + softwareRendering;
    };

  inherit contributorShell;

  # The browsers are large, so only the shell for `just test-browser` has them.
  browserShell = pkgs.mkShell {
    inputsFrom = [ contributorShell ];
    packages = [ pkgs.playwright-test ];
    shellHook = lib.optionalString isLinux ''
      # The same text on every machine. Without a font for sans-serif, WebKit says that its lines have no height.
      export FONTCONFIG_FILE="${browserFonts}"
      # Firefox and WebKit need a GL driver, and so does the GLX of Xvfb, which only looks in /run/opengl-driver.
      # playwright.config.js and just test-browser put it in their environment.
      export MOSAIC_MESA="${pkgs.mesa}"
      export MOSAIC_GL_LIBS="${
        lib.makeLibraryPath [
          pkgs.libglvnd
          pkgs.mesa
        ]
      }"
    '';
  };
}
