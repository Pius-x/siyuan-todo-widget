# Build dist/package.zip for a SiYuan bazaar release.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File build-release.ps1
#
# Thin Windows wrapper around build-release.py, which is the single source of
# the packaging rules and the script CI runs on release tags.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
python -I (Join-Path $root "build-release.py")
if ($LASTEXITCODE -ne 0) {
    throw "python build failed"
}
