# Build dist/package.zip for a SiYuan bazaar release.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File build-release.ps1
# Upload dist/package.zip as the asset of a GitHub Release (tag = plugin.json version).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$dist = Join-Path $root "dist"
$stage = Join-Path $dist "stage"

if (Test-Path $dist) {
    Remove-Item $dist -Recurse -Force
}
New-Item -ItemType Directory -Path $stage | Out-Null

$files = @(
    "plugin.json",
    "index.js",
    "widget.html",
    "icon.png",
    "preview.png",
    "siyuan-todo-helper.exe",
    "build-helper.bat",
    "desktop-layer.ps1",
    "win-style.ps1",
    "README.md",
    "LICENSE"
)

foreach ($f in $files) {
    $src = Join-Path $root $f
    if (!(Test-Path $src)) {
        throw "missing file: $f"
    }
    Copy-Item $src (Join-Path $stage $f)
}

# helper source is shipped so build-helper.bat works from the installed plugin dir
New-Item -ItemType Directory -Path (Join-Path $stage "helper") | Out-Null
Copy-Item (Join-Path $root "helper\Program.cs") (Join-Path $stage "helper\Program.cs")

$zip = Join-Path $dist "package.zip"
Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $zip -Force
Remove-Item $stage -Recurse -Force

Write-Output ("package.zip: " + $zip)
