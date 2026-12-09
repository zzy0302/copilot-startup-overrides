param([string]$CopilotHome = $env:COPILOT_HOME)
$ErrorActionPreference = 'Stop'
if (-not $CopilotHome) { $CopilotHome = Join-Path $HOME '.copilot' }
$destination = Join-Path $CopilotHome 'extensions\startup-overrides'
New-Item -ItemType Directory -Force -Path $destination | Out-Null
$files = @('extension.mjs', 'store.mjs', 'lifecycle.mjs', 'server.mjs', 'ui.html', 'ui.css', 'ui.js')
foreach ($file in $files) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "com.github.copilot\extensions\startup-overrides\$file") -Destination (Join-Path $destination $file) -Force
}
Write-Output "Installed: $destination"
Write-Output 'Reload extensions in Copilot App, then open canvas startup-overrides.'
