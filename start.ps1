param([string]$Python, [int]$Port = 8765)
$ErrorActionPreference = 'Stop'
if (-not $Python) {
    $pythonCommand = Get-Command python -ErrorAction SilentlyContinue
    if ($pythonCommand) { $Python = $pythonCommand.Source }
}
if (-not $Python) {
    $runtime = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending | Select-Object -First 1
    if ($runtime) { $Python = Join-Path $runtime.InstallLocation 'dependencies/python/python.exe' }
}
if (-not $Python -or -not (Test-Path -LiteralPath $Python)) {
    throw 'Python 3.11+ is required. Run ./start.ps1 -Python C:/path/to/python.exe'
}
Push-Location $PSScriptRoot
try { & $Python -m sdpn_server.app --port $Port } finally { Pop-Location }
