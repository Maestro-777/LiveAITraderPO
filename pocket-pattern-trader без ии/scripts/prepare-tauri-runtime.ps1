$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$tauri = Join-Path $root "src-tauri"
$nodeVersion = "22.20.0"
$archive = Join-Path $env:TEMP "node-v$nodeVersion-win-x64.zip"
$extract = Join-Path $env:TEMP "ppt-node-runtime"
$url = "https://nodejs.org/dist/v$nodeVersion/node-v$nodeVersion-win-x64.zip"
Write-Host "Downloading bundled Node.js v$nodeVersion..."
Invoke-WebRequest -Uri $url -OutFile $archive
if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
Expand-Archive -Path $archive -DestinationPath $extract -Force
$target = Join-Path $tauri "resources/node"
New-Item -ItemType Directory -Force $target | Out-Null
Copy-Item (Join-Path $extract "node-v$nodeVersion-win-x64/node.exe") (Join-Path $target "node.exe") -Force
Remove-Item $archive -Force
Remove-Item $extract -Recurse -Force
Write-Host "Bundled Node runtime prepared at $target"
