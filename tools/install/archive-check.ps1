# Opens a window of the installed previewer and checks where it took its libraries from.
param([string]$Preview, [string]$View)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# dxil.dll is absent here, because current versions of DXC only load it to validate shaders.
$wanted = 'SDL3.dll', 'wgpu_native.dll', 'accesskit.dll', 'fribidi.dll', 'vcruntime140.dll', 'dxcompiler.dll'
$app = Start-Process -PassThru -FilePath (Resolve-Path $Preview) -ArgumentList (Resolve-Path $View)
# Without the open handle, PowerShell forgets the exit code.
$null = $app.Handle
try {
    $deadline = (Get-Date).AddSeconds(60)
    do {
        if ($app.HasExited) { throw "The previewer exited with $($app.ExitCode)" }
        if ((Get-Date) -gt $deadline) { throw "No window, or these libraries are missing: $missing" }
        Start-Sleep -Milliseconds 200
        $app.Refresh()
        $loaded = @{}
        foreach ($module in $app.Modules) { $loaded[$module.ModuleName] = $module.FileName }
        $missing = @($wanted | Where-Object { -not $loaded.ContainsKey($_) })
    } until (-not $missing -and $app.MainWindowHandle -ne 0)
    foreach ($name in $wanted) {
        if ($loaded[$name] -notmatch '\\\.mosaic\\(current|versions\\[^\\]+)\\bin\\[^\\]+$') { throw "$name comes from $($loaded[$name])" }
        Write-Output "ok $($loaded[$name])"
    }
    Write-Output "ok window '$($app.MainWindowTitle)'"
    if (-not $app.CloseMainWindow() -or -not $app.WaitForExit(20000)) { throw 'The window did not close' }
    if ($app.ExitCode -ne 0) { throw "The previewer exited with $($app.ExitCode)" }
} finally {
    if (-not $app.HasExited) { $app.Kill() }
}
