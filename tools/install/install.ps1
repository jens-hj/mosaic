<#
.SYNOPSIS
Installs a verified release without cloning Mosaic. Also works as irm ... | iex.
#>
& {
    Set-StrictMode -Version Latest
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    function Invoke-Native([string]$Program) {
        & $Program @args
        if ($LASTEXITCODE -ne 0) { throw "$Program exited with status $LASTEXITCODE" }
    }

    # A 32-bit PowerShell reports its own architecture in the first variable.
    $machine = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($machine -ne 'AMD64') { throw "No Mosaic binary for Windows $machine" }
    $target = 'windows-x86_64'
    $system = Join-Path $env:SystemRoot 'System32'
    $curl = Join-Path $system 'curl.exe'
    $base = if ($env:MOSAIC_RELEASE_URL) { $env:MOSAIC_RELEASE_URL } else { 'https://github.com/jens-hj/mosaic/releases/latest/download' }
    $root = Join-Path $env:USERPROFILE '.mosaic'
    $id = [IO.Path]::GetRandomFileName().Replace('.', '')
    $tmp = Join-Path $root ".install.$id"
    New-Item -ItemType Directory -Force $tmp, (Join-Path $root 'versions') | Out-Null
    try {
        $sums = Join-Path $tmp 'SHA256SUMS.txt'
        Invoke-Native $curl -fsSL "$base/SHA256SUMS.txt" -o $sums
        $entries = @(Get-Content $sums | Where-Object { $_ -match "^[0-9a-f]{64}  mosaic-[0-9][A-Za-z0-9.+-]*-$target\.zip$" })
        if ($entries.Count -ne 1) { throw "Expected exactly one Mosaic archive for $target" }
        $expected, $name = $entries[0] -split '  ', 2
        $archive = Join-Path $tmp $name
        Invoke-Native $curl -fsSL "$base/$name" -o $archive
        $actual = (Get-FileHash -Algorithm SHA256 $archive).Hash.ToLowerInvariant()
        if ($actual -ne $expected) { throw "$name has SHA-256 $actual instead of $expected" }

        $payload = Join-Path $tmp 'payload'
        New-Item -ItemType Directory $payload | Out-Null
        Invoke-Native (Join-Path $system 'tar.exe') -xf $archive -C $payload
        foreach ($file in 'bin\mosaic.exe', 'bin\mosaic_compile.exe', 'bin\mosaic_preview.exe',
            'share\mosaic\web\mosaic_host.js', 'share\mosaic\packages\mosaic_runtime\package.blood') {
            if (-not (Test-Path -PathType Leaf (Join-Path $payload $file))) { throw "$name lacks $file" }
        }
        Invoke-Native (Join-Path $payload 'bin\mosaic.exe') --version

        # Junctions need no privileges, unlike symbolic links. Running programs keep their old version.
        $release = Join-Path $root "versions\$([IO.Path]::GetFileNameWithoutExtension($name))-$id"
        Move-Item $payload $release
        $current = Join-Path $root 'current'
        $next = "$current.$id"
        $old = "$current.$id.old"
        New-Item -ItemType Junction -Path $next -Target $release | Out-Null
        $replaced = Test-Path $current
        if ($replaced) { [IO.Directory]::Move($current, $old) }
        try {
            [IO.Directory]::Move($next, $current)
        } catch {
            if ($replaced) { [IO.Directory]::Move($old, $current) }
            throw
        }
        # This removes the junction only, never the version it points to.
        if ($replaced) { [IO.Directory]::Delete($old) }
    } finally {
        Remove-Item -Recurse -Force $tmp
    }

    $bin = Join-Path $root 'current\bin'
    Write-Output "Installed Mosaic in $bin"
    if (($env:PATH -split ';') -notcontains $bin) {
        Write-Output 'Add it to your PATH, then open a new terminal:'
        Write-Output "  [Environment]::SetEnvironmentVariable('Path', '$bin;' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')"
    }
    $blood = if (Get-Command blood -ErrorAction SilentlyContinue) { (& blood --version) -join "`n" } else { '' }
    if ($blood -notmatch '^blood 0\.0\.28( |$)') {
        Write-Output 'Install Blood 0.0.28 from https://github.com/anomalyco/blood/releases/tag/v0.0.28'
    }
    Write-Output 'Run mosaic doctor to check native prerequisites.'
}
