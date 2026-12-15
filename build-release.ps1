# Build dist/package.zip for a SiYuan bazaar release.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File build-release.ps1
#
# NOTE: bazaar's PR check rejects zip entries whose paths use backslashes.
# Compress-Archive on Windows PowerShell 5.1 writes "\", so we build the zip
# with Python's zipfile which always writes "/" path separators.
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
    "filter-icons.js",
    "icon.png",
    "preview.webp",
    "topbar-icon.svg",
    "siyuan-todo-helper.exe",
    "build-helper.bat",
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

# images referenced by README (marketplace detail page loads relative images from package.zip)
Copy-Item (Join-Path $root "assets") (Join-Path $stage "assets") -Recurse

$zip = Join-Path $dist "package.zip"
$tmpPy = Join-Path $dist "build_zip.py"
$py = @"
import os
import zipfile

stage = r'$stage'
out = r'$zip'

with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for base, dirs, names in os.walk(stage):
        for name in names:
            full = os.path.join(base, name)
            rel = os.path.relpath(full, stage).replace(os.sep, '/')
            z.write(full, rel)

entries = zipfile.ZipFile(out).namelist()
bad = [e for e in entries if '\\' in e]
print('zip entries:', len(entries))
if bad:
    raise SystemExit('ERROR: backslash entries: ' + repr(bad))
"@
Set-Content -Path $tmpPy -Value $py -Encoding UTF8
python -I $tmpPy
if ($LASTEXITCODE -ne 0) {
    throw "python zip build failed"
}
Remove-Item $tmpPy -Force
Remove-Item $stage -Recurse -Force

Write-Output ("package.zip: " + $zip)
