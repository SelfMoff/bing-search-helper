<#
.SYNOPSIS
    Package the extension into a zip file for distribution.

.DESCRIPTION
    Copies only the runtime files (no docs, CI or build scripts) into a temp
    folder and compresses it to dist/bing-search-helper-<version>.zip.

.PARAMETER OutputDirectory
    Where to put the zip. Defaults to .\dist

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File build.ps1
#>
[CmdletBinding()]
param(
    [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
    $OutputDirectory = Join-Path $root 'dist'
}

$manifest = Get-Content (Join-Path $root 'manifest.json') -Raw -Encoding utf8 | ConvertFrom-Json
$version = $manifest.version
$packageName = "bing-search-helper-$version"

$include = @(
    'manifest.json',
    'background.js',
    'panel.html',
    'panel.css',
    'panel.js',
    'icons',
    'README.md',
    'LICENSE',
    'CHANGELOG.md'
)

$stage = Join-Path ([System.IO.Path]::GetTempPath()) ('bsh-build-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null

try {
    foreach ($item in $include) {
        $src = Join-Path $root $item
        if (-not (Test-Path $src)) { throw "Missing file: $item" }
        Copy-Item $src (Join-Path $stage $item) -Recurse -Force
    }

    New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
    $zip = Join-Path $OutputDirectory "$packageName.zip"
    Remove-Item $zip -Force -ErrorAction SilentlyContinue

    Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal

    $size = [math]::Round((Get-Item $zip).Length / 1KB, 1)
    Write-Host "Built: $zip ($size KB, version $version)" -ForegroundColor Green
}
finally {
    Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
}
