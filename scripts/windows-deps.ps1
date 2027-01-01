<#
.SYNOPSIS
Installs the pinned Windows toolchain and libraries into one prefix. Nix does not run on Windows.
.DESCRIPTION
Needs LLVM 16 or newer, the Visual Studio C++ tools with a Windows SDK, CMake, Ninja and Python,
which the windows-2025 runner image has. Everything else is downloaded and checked against the
hashes below. Dot-source <Prefix>\env.ps1 afterwards. GitHub Actions gets the same variables for
its later steps.
#>
param([string]$Prefix = (Join-Path $PSScriptRoot '..\build\windows-deps'))

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Prefix = [IO.Path]::GetFullPath($Prefix)
if (Test-Path (Join-Path $Prefix 'env.ps1')) { throw "$Prefix is already installed. Remove it to install again." }
$Work = Join-Path $Prefix 'work'
foreach ($dir in 'bin', 'lib', 'include\harfbuzz', 'include\fribidi', 'share\licenses', 'work') {
    New-Item -ItemType Directory -Force (Join-Path $Prefix $dir) | Out-Null
}

function Invoke-Native([string]$Program) {
    & $Program @args
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with status $LASTEXITCODE" }
}

function Get-Pinned([string]$File, [string]$Url, [string]$Sha256) {
    Invoke-Native curl.exe -fsSL --retry 5 --retry-all-errors -o $File $Url
    $actual = (Get-FileHash -Algorithm SHA256 $File).Hash.ToLowerInvariant()
    if ($actual -ne $Sha256) { throw "$Url has SHA-256 $actual instead of $Sha256" }
}

# Downloads, verifies and unpacks an archive. Returns its directory.
function Expand-Pinned([string]$Name, [string]$Url, [string]$Sha256) {
    $archive = Join-Path $Work "$Name.archive"
    Get-Pinned $archive $Url $Sha256
    $target = Join-Path $Work $Name
    New-Item -ItemType Directory $target | Out-Null
    # The tar of Windows reads zip as well. Git Bash puts a GNU tar without zip support first on PATH.
    Invoke-Native "$env:SystemRoot\System32\tar.exe" -xf $archive -C $target
    $target
}

function Install-Files([string]$Directory, [string[]]$Sources) {
    Copy-Item -Recurse -Force $Sources (Join-Path $Prefix $Directory)
}

# Release archives ship these texts beside the libraries.
function Install-Licenses([string]$Name, [string[]]$Sources) {
    $target = Join-Path $Prefix "share\licenses\$Name"
    New-Item -ItemType Directory $target | Out-Null
    Copy-Item $Sources $target
}

# Blood may otherwise pick a MinGW Clang from PATH (anomalyco/blood#13756).
$llvm = Join-Path $env:ProgramFiles 'LLVM\bin'
$clang = Join-Path $llvm 'clang.exe'
$clangVersion = (Invoke-Native $clang --version) -join "`n"
if ($clangVersion -notmatch 'Target: x86_64-pc-windows-msvc') { throw "$clang does not target MSVC:`n$clangVersion" }

# INCLUDE and LIB have to be complete. Clang stops looking for the SDK as soon as one is set.
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$studio = Invoke-Native $vswhere -latest -products '*' -property installationPath `
    -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64
if (-not $studio) { throw 'Visual Studio has no C++ tools' }
$vcvars = Join-Path $studio 'VC\Auxiliary\Build\vcvars64.bat'
$msvc = @{}
foreach ($line in Invoke-Native cmd.exe /d /c "`"$vcvars`" >nul && set") {
    $key, $value = $line -split '=', 2
    $msvc[$key] = $value
}
$include = @("$Prefix\include", "$Prefix\include\freetype2", $msvc['INCLUDE'].TrimEnd(';')) -join ';'
$lib = @("$Prefix\lib", $msvc['LIB'].TrimEnd(';')) -join ';'
$env:INCLUDE = $include
$env:LIB = $lib

$github = 'https://github.com'
$blood = Expand-Pinned blood "$github/anomalyco/blood/releases/download/v0.0.28/blood-0.0.28-windows-x86_64.zip" `
    096ab95093b94792736121437f43f5eed7a240d14030196c126db79dd1f6aa0b
$just = Expand-Pinned just "$github/casey/just/releases/download/1.60.0/just-1.60.0-x86_64-pc-windows-msvc.zip" `
    a23fd42ff359286f4e5144c95d577c5dcda5f8ad4087c0c57ed03178c71adec0
$sdl = Expand-Pinned sdl "$github/libsdl-org/SDL/releases/download/release-3.4.22/SDL3-devel-3.4.22-VC.zip" `
    8e2abf2c6a0d91593b1cc9af6da5368f916da7fc8defae1bb1921247ba30954b
$wgpu = Expand-Pinned wgpu "$github/gfx-rs/wgpu-native/releases/download/v29.0.1.1/wgpu-windows-x86_64-msvc-release.zip" `
    7e67d7445c42aeb85e30f88930fd8d7d83ee769e3390aeb1ada75ebf3cf78132
$accesskit = Expand-Pinned accesskit "$github/AccessKit/accesskit-c/releases/download/0.24.0/accesskit-c-0.24.0.zip" `
    648da01c966ad94aef91d15b3af3ffb1f988c137368608b441e3ca4e949cc186
$warp = Expand-Pinned warp https://api.nuget.org/v3-flatcontainer/microsoft.direct3d.warp/1.0.23/microsoft.direct3d.warp.1.0.23.nupkg `
    700769c2beeea43561f0a0e4337532fbd712be37db8a005ab72f17823f34f3f5
$dxc = Expand-Pinned dxc "$github/microsoft/DirectXShaderCompiler/releases/download/v1.10.2611/dxc_2026_11_26.zip" `
    c3a3a2ae487b80907671eb2b141749a875fe316f50de228d1bf20eb96374f113
$freetype = Expand-Pinned freetype https://downloads.sourceforge.net/project/freetype/freetype2/2.15.0/freetype-2.15.0.tar.xz `
    93cd47eb719c325107f2d3cf087d06299e944c3b48a40b55537302304dea1dd5
$harfbuzz = Expand-Pinned harfbuzz "$github/harfbuzz/harfbuzz/releases/download/14.5.1/harfbuzz-14.5.1.tar.xz" `
    7e2fa4e8c7c98e8d8140671f5772542afaaa6acccfbd746506886b6d85f7f8d6
$fribidi = Expand-Pinned fribidi "$github/fribidi/fribidi/releases/download/v1.0.18/fribidi-1.0.18.tar.xz" `
    1de5e8073d035388b71d0b2d452b1da1f8caeea8a7702997b401fe1b6250727f
$unibreak = Expand-Pinned unibreak "$github/adah1972/libunibreak/releases/download/libunibreak_7_0/libunibreak-7.0.tar.gz" `
    8c9a6e121736cd0d5c890ae3ae96f3f4010a19aa040f1dbded833a62a87717d3
# The UI Automation client of scripts/platform/windows.py
$comtypes = Expand-Pinned comtypes https://files.pythonhosted.org/packages/2b/ea/5f07655b0001329174cb335eb57b6dc6b408c4a82c394f41539bdb618bb6/comtypes-1.5.1-py3-none-any.whl `
    364728c248bab2e5306739b008cebd203fc4d8293c5e3fc70d418e72a6c51be7
Get-Pinned "$Work\LICENSE.MIT" https://raw.githubusercontent.com/gfx-rs/wgpu-native/v29.0.1.1/LICENSE.MIT `
    c7fea58d1cfe49634cd92e54fc10a9d871f4b275321a4cd8c09e449122caaeb4

Move-Item $blood "$Prefix\blood"
Move-Item $comtypes "$Prefix\python"
Install-Files bin "$just\just.exe"

$sdl = "$sdl\SDL3-3.4.22"
Install-Files include "$sdl\include\SDL3"
Install-Files lib "$sdl\lib\x64\SDL3.lib"
Install-Files bin "$sdl\lib\x64\SDL3.dll"
Install-Licenses SDL3 "$sdl\LICENSE.txt"

# The archive's own wgpu_native.lib is a 54 MB static library without the system libraries it needs.
Install-Files include "$wgpu\include\webgpu"
Copy-Item "$wgpu\lib\wgpu_native.dll.lib" "$Prefix\lib\wgpu_native.lib"
Install-Files bin "$wgpu\lib\wgpu_native.dll"
Install-Licenses wgpu-native "$Work\LICENSE.MIT"

$accesskit = "$accesskit\accesskit-c-0.24.0"
Install-Files include "$accesskit\include\accesskit.h"
Install-Files lib "$accesskit\lib\windows\x86_64\msvc\shared\accesskit.lib"
Install-Files bin "$accesskit\lib\windows\x86_64\msvc\shared\accesskit.dll"
Install-Licenses accesskit-c "$accesskit\LICENSE-*", "$accesskit\LICENSE.chromium"

# wgpu-native finds this shader compiler on PATH. Its fallback, the FXC of Windows, is many times slower.
Install-Files bin "$dxc\bin\x64\dxcompiler.dll", "$dxc\bin\x64\dxil.dll"
Install-Licenses DirectXShaderCompiler "$dxc\LICEN?E-*.txt"

# Blood, wgpu-native and AccessKit need this runtime, which a clean Windows lacks.
$runtime = Get-Item "$($msvc['VCToolsRedistDir'])x64\Microsoft.VC*.CRT\vcruntime140.dll"
Install-Files bin $runtime.FullName

# The software adapter that MOSAIC_WARP_DLL puts in place of the one in System32.
New-Item -ItemType Directory "$Prefix\warp" | Out-Null
Install-Files warp "$warp\build\native\bin\x64\d3d10warp.dll"

# The text stack uses the DLL runtime that Blood links. It is static apart from FriBidi, whose
# LGPL lets users replace the library.
$clangCl = Join-Path $llvm 'clang-cl.exe'
$freetype = "$freetype\freetype-2.15.0"
Invoke-Native cmake -S $freetype -B "$Work\freetype-build" -G Ninja `
    "-DCMAKE_C_COMPILER=$($clangCl -replace '\\', '/')" -DCMAKE_BUILD_TYPE=Release `
    -DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreadedDLL -DCMAKE_POLICY_DEFAULT_CMP0091=NEW `
    "-DCMAKE_INSTALL_PREFIX=$($Prefix -replace '\\', '/')" -DCMAKE_INSTALL_LIBDIR=lib -DBUILD_SHARED_LIBS=OFF `
    -DFT_DISABLE_HARFBUZZ=ON -DFT_DISABLE_PNG=ON -DFT_DISABLE_BROTLI=ON -DFT_DISABLE_BZIP2=ON -DFT_DISABLE_ZLIB=ON
Invoke-Native cmake --build "$Work\freetype-build" --target install
Install-Licenses freetype "$freetype\LICENSE.TXT", "$freetype\docs\FTL.TXT"

function Build-Objects([string]$Compiler, [string]$Name, [string]$Directory, [string[]]$Sources, [string[]]$Flags) {
    $objects = Join-Path $Work "$Name-objects"
    New-Item -ItemType Directory $objects | Out-Null
    Push-Location $Directory
    try {
        # The compiler prints source names, which must stay out of the result.
        Invoke-Native $Compiler /nologo /c /O2 /MD /w @Flags "/Fo$objects\" @Sources | Out-Host
    } finally {
        Pop-Location
    }
    (Get-ChildItem "$objects\*.obj").FullName
}

function Build-Library([string]$Compiler, [string]$Name, [string]$Directory, [string[]]$Sources, [string[]]$Flags) {
    $objects = @(Build-Objects @PSBoundParameters)
    Invoke-Native (Join-Path $llvm 'llvm-lib.exe') /nologo "/out:$Prefix\lib\$Name.lib" @objects
}

$harfbuzz = "$harfbuzz\harfbuzz-14.5.1\src"
# The C++ headers of Visual Studio refuse a Clang that is older than they expect. Their own compiler always fits.
$cl = Join-Path $msvc['VCToolsInstallDir'] 'bin\Hostx64\x64\cl.exe'
Build-Library $cl harfbuzz $harfbuzz harfbuzz.cc '/std:c++17', '/GR-', '/bigobj', '/DHAVE_FREETYPE'
Install-Files include\harfbuzz "$harfbuzz\*.h"
Install-Licenses harfbuzz "$harfbuzz\..\COPYING"

$fribidi = "$fribidi\fribidi-1.0.18\lib"
$config = Get-Content -Raw "$fribidi\fribidi-config.h.in"
$values = @{
    configure_input = 'Written by scripts/windows-deps.ps1'; PACKAGE = 'fribidi'; PACKAGE_NAME = 'GNU FriBidi'
    PACKAGE_BUGREPORT = 'https://github.com/fribidi/fribidi/issues/new'; FRIBIDI_VERSION = '1.0.18'
    FRIBIDI_MAJOR_VERSION = '1'; FRIBIDI_MINOR_VERSION = '0'; FRIBIDI_MICRO_VERSION = '18'
    FRIBIDI_INTERFACE_VERSION = '4'; SIZEOF_INT = '4'; FRIBIDI_MSVC_BUILD_PLACEHOLDER = ''
}
foreach ($key in $values.Keys) { $config = $config.Replace("@$key@", $values[$key]) }
if ($config -match '@\w+@') { throw "fribidi-config.h keeps $($Matches[0])" }
Set-Content -Encoding ascii "$fribidi\fribidi-config.h" $config
$objects = @(Build-Objects $clangCl fribidi $fribidi (Get-ChildItem "$fribidi\*.c").Name `
    '/I.', '/DFRIBIDI_BUILD', '/DHAVE_STDLIB_H', '/DHAVE_STRING_H', '/DSTDC_HEADERS', '/DHAVE_STRINGIZE')
Invoke-Native (Join-Path $llvm 'lld-link.exe') /nologo /dll "/out:$Prefix\bin\fribidi.dll" "/implib:$Prefix\lib\fribidi.lib" @objects
Install-Licenses fribidi "$fribidi\..\COPYING"
Install-Files include\fribidi "$fribidi\fribidi*.h"

$unibreak = "$unibreak\libunibreak-7.0\src"
Build-Library $clangCl unibreak $unibreak @('unibreakbase.c', 'unibreakdef.c', 'linebreak.c', 'linebreakdata.c', 'linebreakdef.c',
    'eastasianwidthdef.c', 'emojidef.c', 'graphemebreak.c', 'wordbreak.c') @()
Install-Files include "$unibreak\*.h"
Install-Licenses libunibreak "$unibreak\..\LICENCE"

$environment = [ordered]@{
    BLOOD_CC = $clang
    BLOOD_WASM_LD = Join-Path $llvm 'wasm-ld.exe'
    MOSAIC_WASM_CC = $clang
    MOSAIC_WARP_DLL = "$Prefix\warp\d3d10warp.dll"
    PYTHONPATH = "$Prefix\python"
    SDL3_DIR = $Prefix
    WGPU_NATIVE_DIR = $Prefix
    INCLUDE = $include
    LIB = $lib
}
# LLVM comes first for the plain `clang` of the hot reload fixtures and mosaic doctor.
$paths = "$Prefix\blood\bin", "$Prefix\bin", $llvm
$script = foreach ($entry in $environment.GetEnumerator()) { "`$env:$($entry.Key) = '$($entry.Value -replace "'", "''")'" }
$script += "`$env:PATH = '$($paths -join ';');' + `$env:PATH"
Remove-Item -Recurse -Force $Work
Set-Content "$Prefix\env.ps1" $script
if ($env:GITHUB_ENV) {
    $environment.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" } | Add-Content $env:GITHUB_ENV
    # Each line goes in front of the ones before it.
    $paths[($paths.Count - 1)..0] | Add-Content $env:GITHUB_PATH
}
Invoke-Native "$Prefix\blood\bin\blood.exe" --version
Write-Output "Installed the Windows dependencies in $Prefix"
